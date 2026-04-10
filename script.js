const { exec } = require("child_process");
const util = require("util");
const fs = require("fs");

const execAsync = util.promisify(exec);
const envVars = process.env // all env vars are already injected by EC

// ── env ────────────────────────────────────────────────────────────────────
const REPO_URL            = process.env.REPO_URL;
const PROJECT_ID          = process.env.PROJECT_ID;       // e.g. "user123-myapp"  → anchor for everything
const USER_ID             = process.env.USER_ID;           // tied to your user DB record
const AWS_REGION          = process.env.AWS_REGION ;
const AWS_ACCOUNT_ID      = process.env.AWS_ACCOUNT_ID;   // no more hardcoded account
const EXEC_ROLE           = process.env.ECS_EXEC_ROLE_ARN;
const BACKEND_CALLBACK_URL = process.env.BACKEND_CALLBACK_URL; // your API endpoint
const CALLBACK_SECRET     = process.env.CALLBACK_SECRET;   // shared secret for auth

// ── dynamic per-project names ──────────────────────────────────────────────
const ECR_REGISTRY = `${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com`;
const ECR_REPO     = PROJECT_ID;                          // one ECR repo per project
const ECR_URI      = `${ECR_REGISTRY}/${ECR_REPO}`;
const IMAGE_TAG    = Date.now().toString();                // versioned tag, never overwrites
const IMAGE        = `${ECR_URI}:${IMAGE_TAG}`;

// shared cluster is fine — isolate at the service/task level per project
const CLUSTER      = process.env.ECS_CLUSTER || "shared-cluster";
const SERVICE      = `svc-${PROJECT_ID}`;
const TASK_FAMILY  = `task-${PROJECT_ID}`;
const LOG_GROUP    = `/ecs/${PROJECT_ID}`;

const SUBNETS         = (process.env.SUBNETS || "").split(",").filter(Boolean);
const SECURITY_GROUPS = (process.env.SECURITY_GROUPS || "").split(",").filter(Boolean);

// ── helpers ────────────────────────────────────────────────────────────────
async function run(cmd, opts = {}) {
  console.log("\n👉", cmd.trim().replace(/\s+/g, " "));
  const { stdout, stderr } = await execAsync(cmd, { 
    maxBuffer: 10 * 1024 * 1024,
    ...opts,
  });
  if (stdout.trim()) console.log(stdout.trim());
  if (stderr.trim()) console.error(stderr.trim());
  return stdout.trim();
}

// ── 1. clone ───────────────────────────────────────────────────────────────
async function setupProject() {
  const dir = `/tmp/${PROJECT_ID}`;
  await run(`rm -rf ${dir}`);
  await run(`git clone ${REPO_URL} ${dir}`);

  if (!fs.existsSync(`${dir}/Dockerfile`)) {
    console.log("📝 No Dockerfile found — generating one");
    fs.writeFileSync(
      `${dir}/Dockerfile`,
      [
        "FROM node:18-alpine AS deps",
        "WORKDIR /app",
        "COPY package*.json ./",
        "RUN npm ci",
        "",
        "FROM node:18-alpine AS builder",
        "WORKDIR /app",
        "COPY --from=deps /app/node_modules ./node_modules",
        "COPY . .",
        "RUN npm run build",
        "",
        "FROM node:18-alpine AS runner",
        "WORKDIR /app",
        "ENV NODE_ENV=production",
        "COPY --from=builder /app/public ./public",
        "COPY --from=builder /app/.next/standalone ./",
        "COPY --from=builder /app/.next/static ./.next/static",
        "EXPOSE 3000",
        'CMD ["node", "server.js"]',
        "",
      ].join("\n")
    );
  }

  return dir;
}

// ── 2. ECR repo ────────────────────────────────────────────────────────────
async function ensureEcrRepo() {
  try {
    await run(
      `aws ecr describe-repositories --repository-names ${ECR_REPO} --region ${AWS_REGION}`
    );
    console.log("✅ ECR repo already exists");
  } catch {
    console.log("🆕 Creating ECR repo...");
    await run(
      `aws ecr create-repository --repository-name ${ECR_REPO} --region ${AWS_REGION}`
    );
  }
}

// ── 3. build + push ────────────────────────────────────────────────────────
async function buildAndPush(dir) {
  await ensureEcrRepo();

  await run(`docker build -t ${IMAGE} ${dir}`);

  await run(
    `aws ecr get-login-password --region ${AWS_REGION}` +
      ` | docker login --username AWS --password-stdin ${ECR_URI}`
  );

  await run(`docker push ${IMAGE}`);
  return IMAGE;
}

// ── 4. ECS cluster ─────────────────────────────────────────────────────────
async function ensureCluster() {
  const out = await run(`aws ecs list-clusters --region ${AWS_REGION}`);
  if (!out.includes(CLUSTER)) {
    console.log("🆕 Creating cluster...");
    await run(
      `aws ecs create-cluster --cluster-name ${CLUSTER} --region ${AWS_REGION}`
    );
  } else {
    console.log("✅ Cluster exists");
  }
}

// ── 5. task definition ─────────────────────────────────────────────────────
async function registerTask(image) {
  if (!EXEC_ROLE) throw new Error("ECS_EXEC_ROLE_ARN is required for Fargate");

  const environment = Object.entries(process.env)
  .map(([name, value]) => ({ name, value: value ?? "" }));
  console.log(
    `📦 Forwarding ${environment.length} env vars to ECS task:`,
    environment.map((e) => e.name).join(", ")
  );

  const taskDef = {
    family: TASK_FAMILY,
    networkMode: "awsvpc",
    requiresCompatibilities: ["FARGATE"],
    cpu: "256",
    memory: "512",
    executionRoleArn: EXEC_ROLE,
    containerDefinitions: [
      {
        name: "app",
        image,
        essential: true,
        portMappings: [{ containerPort: 3000, protocol: "tcp" }],
        environment, // <-- injected here
        logConfiguration: {
          logDriver: "awslogs",
          options: {
            "awslogs-group": LOG_GROUP,
            "awslogs-region": AWS_REGION,
            "awslogs-stream-prefix": "ecs",
            "awslogs-create-group": "true",
          },
        },
      },
    ],
  };

  fs.writeFileSync("/tmp/taskdef.json", JSON.stringify(taskDef, null, 2));
  await run(
    `aws ecs register-task-definition --cli-input-json file:///tmp/taskdef.json --region ${AWS_REGION}`
  );
}
// ── 6. service ─────────────────────────────────────────────────────────────
async function serviceExists() {
  const out = await run(
    `aws ecs describe-services --cluster ${CLUSTER} --services ${SERVICE} --region ${AWS_REGION}`
  );
  const parsed = JSON.parse(out);
  return (
    Array.isArray(parsed.services) &&
    parsed.services.some((s) => s.status === "ACTIVE")
  );
}

async function createService() {
  console.log("🆕 Creating service...");
  if (!SUBNETS.length) throw new Error("SUBNETS env var is required");
  if (!SECURITY_GROUPS.length) throw new Error("SECURITY_GROUPS env var is required");

  await run(
    `aws ecs create-service` +
      ` --cluster ${CLUSTER}` +
      ` --service-name ${SERVICE}` +
      ` --task-definition ${TASK_FAMILY}` +
      ` --desired-count 1` +
      ` --launch-type FARGATE` +
      ` --region ${AWS_REGION}` +
      ` --network-configuration "awsvpcConfiguration={subnets=[${SUBNETS.join(",")}],securityGroups=[${SECURITY_GROUPS.join(",")}],assignPublicIp=ENABLED}"`
  );
}

async function updateService() {
  console.log("🔄 Updating service...");
  await run(
    `aws ecs update-service` +
      ` --cluster ${CLUSTER}` +
      ` --service ${SERVICE}` +
      ` --force-new-deployment` +
      ` --region ${AWS_REGION}`
  );
}

async function deploy(image) {
  await ensureCluster();
  await registerTask(image);
  if (await serviceExists()) {
    await updateService();
  } else {
    await createService();
  }
}

// ── 7. get public IP of running task ──────────────────────────────────────
async function getDeployedUrl() {
  console.log("⏳ Waiting for service to stabilise...");

  await run(
    `aws ecs wait services-stable --cluster ${CLUSTER} --services ${SERVICE} --region ${AWS_REGION}`
  );

  const taskListOut = await run(
    `aws ecs list-tasks --cluster ${CLUSTER} --service-name ${SERVICE} --region ${AWS_REGION}`
  );
  const { taskArns } = JSON.parse(taskListOut);
  if (!taskArns || !taskArns.length) throw new Error("No running tasks found");

  const taskDescOut = await run(
    `aws ecs describe-tasks --cluster ${CLUSTER} --tasks ${taskArns[0]} --region ${AWS_REGION}`
  );
  const task = JSON.parse(taskDescOut).tasks[0];

  const eniDetail = task.attachments[0].details.find(
    (d) => d.name === "networkInterfaceId"
  );
  if (!eniDetail) throw new Error("Could not find ENI on task");

  const eniOut = await run(
    `aws ec2 describe-network-interfaces --network-interface-ids ${eniDetail.value} --region ${AWS_REGION}`
  );
  const publicIp = JSON.parse(eniOut).NetworkInterfaces[0].Association.PublicIp;

  return `http://${publicIp}:3000`;
}

// ── 8. backend callback via fetch ─────────────────────────────────────────
async function notifyBackend({ deployedUrl = null, image = null, status, error = null }) {
  if (!BACKEND_CALLBACK_URL) {
    console.log("⚠️  BACKEND_CALLBACK_URL not set — skipping callback");
    return;
  }

  const payload = {
    projectId:   PROJECT_ID,
    userId:      USER_ID,
    status,                         // "success" | "failed"
    deployedUrl,
    image,
    ecrUri:      ECR_URI,
    imageTag:    IMAGE_TAG,
    cluster:     CLUSTER,
    service:     SERVICE,
    taskFamily:  TASK_FAMILY,
    region:      AWS_REGION,
    deployedAt:  new Date().toISOString(),
    error,
  };

  console.log(`\n📡 Notifying backend → ${BACKEND_CALLBACK_URL}`);

  const response = await fetch(BACKEND_CALLBACK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      // shared secret so your API can verify the call is from the pipeline
      ...(CALLBACK_SECRET && { "x-callback-secret": CALLBACK_SECRET }),
    },
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Backend callback failed: ${response.status} — ${text}`);
  }

  const data = await response.json();
  console.log("✅ Backend notified:", JSON.stringify(data));
}

// ── main ───────────────────────────────────────────────────────────────────
async function main() {
  const missing = [
    "REPO_URL",
    "PROJECT_ID",
    "USER_ID",
    "AWS_ACCOUNT_ID",
    "ECS_EXEC_ROLE_ARN",
    "SUBNETS",
    "SECURITY_GROUPS",
  ].filter((k) => !process.env[k]);

  if (missing.length) {
    throw new Error("Missing required env vars: " + missing.join(", "));
  }

  let deployedUrl = null;
  let builtImage  = null;

  try {
    const dir  = await setupProject();
    builtImage = await buildAndPush(dir);
    await deploy(builtImage);
    deployedUrl = await getDeployedUrl();

    console.log("\n🚀 PIPELINE COMPLETE");
    console.log("   Image:       ", builtImage);
    console.log("   Deployed URL:", deployedUrl);

    await notifyBackend({
      status:     "success",
      image:      builtImage,
      deployedUrl,
    });

  } catch (err) {
    console.error("\n❌ Pipeline failed:", err.message);

    // best-effort failure notification — don't throw if this also fails
    try {
      await notifyBackend({
        status: "failed",
        image:  builtImage,
        error:  err.message,
      });
    } catch (notifyErr) {
      console.error("⚠️  Callback also failed:", notifyErr.message);
    }

    process.exit(1);
  }
}

main();