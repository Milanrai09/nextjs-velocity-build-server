import 'dotenv/config'
import { Server } from 'socket.io'
import Redis from 'ioredis'

/* ================================
   Environment
================================ */
const SOCKET_PORT = parseInt(process.env.SOCKET_PORT || '3001')

if (!process.env.REDIS_URL) {
  throw new Error('REDIS_URL is not defined')
}

/* ================================
   Redis Subscriber (Valkey)
================================ */
const subscriber = new Redis(process.env.REDIS_URL, {
  tls: process.env.REDIS_URL.startsWith('rediss://') ? {} : undefined,
  retryStrategy(times) {
    return Math.min(times * 1000, 5000)
  }
})

subscriber.on('connect', () => {
  console.log('Redis subscriber connected')
})

subscriber.on('error', err => {
  console.error('Redis subscriber error:', err)
})

/* ================================
   Socket.IO Server
================================ */
const io = new Server({
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
})

io.on('connection', socket => {
  console.log(`Client connected: ${socket.id}`)

  socket.on('subscribe', channel => {
    if (!channel) return
    socket.join(channel)

    socket.emit('message', {
      type: 'system',
      text: `Joined channel ${channel}`
    })

    console.log(`${socket.id} subscribed to ${channel}`)
  })

  socket.on('disconnect', () => {
    console.log(`Client disconnected: ${socket.id}`)
  })
})

/* ================================
   Redis -> Socket Bridge
================================ */
async function initRedisSubscribe() {
  await subscriber.psubscribe('logs:*')
  console.log('Subscribed to Redis channels: logs:*')

  subscriber.on('pmessage', (pattern, redisChannel, message) => {
    const room = redisChannel.replace('logs:', '')

    let payload = message
    try {
      payload = JSON.parse(message)
    } catch (_) {}

    // Terminal log for each incoming Redis message
    if (typeof payload === 'object' && payload !== null) {
      console.log(
        `[Redis] channel=${redisChannel} room=${room} level=${payload.level || 'info'} message=${payload.message || ''}`
      )
    } else {
      console.log(`[Redis] channel=${redisChannel} room=${room} message=${String(payload)}`)
    }

    io.to(room).emit('message', payload)
  })
}

initRedisSubscribe().catch(err => {
  console.error('Failed to subscribe:', err)
  process.exit(1)
})

/* ================================
   Start server
================================ */
io.listen(SOCKET_PORT, () => {
  console.log(`Socket.IO server running on port ${SOCKET_PORT}`)
})

/* ================================
   Graceful shutdown
================================ */
function shutdown() {
  console.log('Shutting down...')
  subscriber.disconnect()
  io.close(() => process.exit(0))
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
