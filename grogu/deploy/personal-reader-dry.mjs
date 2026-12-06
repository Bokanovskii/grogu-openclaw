import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { connect as connectSocket, Socket } from "node:net";
import { connect, createServer } from "node:tls";

const root = "/private/var/db/ai.grogu.seaglass-dry";
const reader =
  "/Library/PrivilegedHelperTools/ai.grogu.seaglass-reader/payload/bin/ai.grogu.seaglass-reader";
const witness = Buffer.from("SEAGLASS_NO_READ_V1\n", "ascii");
const readerIdentity = "connection-service.localhost";
const runtimeIdentity = "protected-runtime.localhost";
const timeoutMs = 5_000;

function tls(paths) {
  return {
    ca: readFileSync(paths.ca),
    cert: readFileSync(paths.cert),
    key: readFileSync(paths.key),
    minVersion: "TLSv1.3",
    rejectUnauthorized: true,
  };
}

function hasIdentity(socket, identity) {
  return socket.authorized && socket.getPeerX509Certificate()?.subjectAltName === `DNS:${identity}`;
}

function exactWitness(stream, trailingStream) {
  let matched = 0;
  let invalid = false;
  stream.on("data", (chunk) => {
    if (!chunk.equals(witness.subarray(matched, matched + chunk.length))) {
      invalid = true;
    }
    matched += chunk.length;
  });
  trailingStream?.on("data", () => {
    invalid = true;
  });
  return () => !invalid && matched === witness.length;
}

function runReader() {
  return new Promise((resolve, reject) => {
    const child = spawn(reader, [], {
      cwd: "/",
      env: {},
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    const matches = exactWitness(child.stdout, child.stderr);
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0 && signal === null && matches()) {
        resolve();
      } else {
        reject(new Error("Native dry witness refused"));
      }
    });
  });
}

// The privileged owner binds the socket and checks this process's kernel identity.
// The reader still acts as the TLS server, regardless of Unix connection direction.
function serve(paths) {
  return new Promise((resolve, reject) => {
    const server = createServer({ ...tls(paths), requestCert: true, handshakeTimeout: timeoutMs });
    const raw = connectSocket(`${root}/probe.sock`);
    const deadline = AbortSignal.timeout(timeoutMs * 2);
    const refuse = () => {
      raw.destroy();
      reject(new Error("Dry reader did not settle"));
    };
    deadline.addEventListener("abort", refuse, { once: true });
    raw.once("error", refuse);
    server.once("tlsClientError", refuse);
    server.once("secureConnection", (socket) => {
      socket.once("error", refuse);
      socket.once("data", refuse);
      if (!hasIdentity(socket, runtimeIdentity)) {
        refuse();
        return;
      }
      void runReader().then(() => {
        if (!socket.destroyed) {
          socket.end(witness, () => {
            deadline.removeEventListener("abort", refuse);
            resolve();
          });
        }
      }, refuse);
    });
    raw.once("connect", () => server.emit("connection", raw));
  });
}

function probe(paths) {
  return new Promise((resolve, reject) => {
    const raw = new Socket({ fd: 0 });
    const socket = connect({
      ...tls(paths),
      socket: raw,
      servername: readerIdentity,
      checkServerIdentity: (_hostname, certificate) =>
        certificate.subjectaltname === `DNS:${readerIdentity}`
          ? undefined
          : new Error("Wrong reader role"),
    });
    const matches = exactWitness(socket);
    socket.setTimeout(timeoutMs * 2, () => socket.destroy(new Error("Dry probe timed out")));
    socket.once("error", reject);
    socket.once("end", () => {
      if (hasIdentity(socket, readerIdentity) && matches()) {
        resolve();
      } else {
        reject(new Error("Dry probe did not receive an authenticated witness"));
      }
    });
  });
}

try {
  if (process.argv.length !== 3) {
    throw new Error("Fixed dry mode required");
  }
  switch (process.argv[2]) {
    case "reader":
      await serve(JSON.parse(readFileSync(`${root}/reader-tls.json`, "utf8")));
      break;
    case "runtime":
      await probe(
        JSON.parse(readFileSync("/private/etc/ai.grogu.personal-reader-runtime.json", "utf8")).tls,
      );
      break;
    default:
      throw new Error("Unknown dry mode");
  }
} catch {
  process.stderr.write("Seaglass dry transport refused.\n");
  process.exitCode = 1;
}
