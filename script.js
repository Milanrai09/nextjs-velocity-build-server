require('dotenv').config()

const { exec } = require('child_process')
const path = require('path')
const fs = require('fs')
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3')
const mime = require('mime-types')
const Redis = require('ioredis')

/* ================================
   Environment checks
================================ */
if (!process.env.REDIS_URL) throw new Error('REDIS_URL is not defined')
if (!process.env.PROJECT_ID) throw new Error('PROJECT_ID is not defined')
if (!process.env.S3_BUCKET) throw new Error('S3_BUCKET is not defined')

const PROJECT_ID = process.env.PROJECT_ID
const BUCKET_NAME = process.env.S3_BUCKET
const OUTPUT_PREFIX = (process.env.S3_OUTPUT_PREFIX ?? `${PROJECT_ID}`)
  .trim()
  .replace(/^\/+|\/+$/g, '')

/* ================================
   Redis Publisher (Valkey)
================================ */
const publisher = new Redis(process.env.REDIS_URL, {
  tls: process.env.REDIS_URL.startsWith('rediss://') ? {} : undefined,
  retryStrategy(times) {
    return Math.min(times * 1000, 5000)
  }
})

publisher.on('connect', () => {
  console.log('✅ Redis publisher connected')
})

publisher.on('error', err => {
  console.error('❌ Redis publisher error:', err)
})

/* ================================
   Redis log helper
================================ */
function publishLog(message, level = 'info') {
  if (!publisher.status || publisher.status !== 'ready') return

  publisher.publish(
    `logs:${PROJECT_ID}`,
    JSON.stringify({
      level,
      message: String(message).trim(),
      timestamp: Date.now()
    })
  )
}

/* ================================
   AWS S3 Client
================================ */
const s3Client = new S3Client({
  region: process.env.AWS_REGION,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
  }
})

/* ================================
   Main build flow
================================ */
async function init() {
  publishLog('Build started')

  const outDirPath = path.join(__dirname, 'output')

  const process = exec(`cd ${outDirPath} && npm install && npm run build`)

  process.stdout.on('data', data => {
    publishLog(data)
  })

  process.stderr.on('data', data => {
    publishLog(data, 'error')
  })

  process.on('close', async code => {
    publishLog(`Build finished with exit code ${code}`)

    if (code !== 0) {
      publishLog('Build failed, aborting upload', 'error')
      return shutdown()
    }

    const distPath = path.join(outDirPath, 'dist')
    if (!fs.existsSync(distPath)) {
      publishLog('dist folder not found', 'error')
      return shutdown()
    }

    publishLog('Starting upload')

    const files = fs.readdirSync(distPath, { recursive: true })

    for (const file of files) {
      const filePath = path.join(distPath, file)
      if (fs.lstatSync(filePath).isDirectory()) continue

      const normalizedFile = String(file).split(path.sep).join('/')
      const s3Key = OUTPUT_PREFIX
        ? `${OUTPUT_PREFIX}/${normalizedFile}`
        : normalizedFile

      publishLog(`Uploading ${normalizedFile} to ${s3Key}`)

      await s3Client.send(
        new PutObjectCommand({
          Bucket: BUCKET_NAME,
          Key: s3Key,
          Body: fs.createReadStream(filePath),
          ContentType: mime.lookup(filePath) || 'application/octet-stream'
        })
      )

      publishLog(`Uploaded ${normalizedFile}`)
    }

    publishLog('Build + upload completed successfully')
    shutdown()
  })
}

function shutdown() {
  publishLog('Shutting down')
  publisher.disconnect()
}

/* ================================
   Start
================================ */
init().catch(err => {
  publishLog(`Fatal error: ${err.message}`, 'error')
  shutdown()
})
