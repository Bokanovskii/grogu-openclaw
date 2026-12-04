import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveSystemBin } from "../../src/infra/resolve-system-bin.js";

const serviceIdentity = "connection-service.localhost";
const runtimeIdentity = "protected-runtime.localhost";

export function connectionFixtureCertificates(dir: string) {
  const openssl = resolveSystemBin("openssl");
  if (!openssl) {
    throw new Error("The local connection fixture requires openssl.");
  }
  const run = (...args: string[]) =>
    execFileSync(openssl, args, { cwd: dir, stdio: "pipe", timeout: 10_000 });
  const read = (file: string) => readFileSync(join(dir, file));
  writeFileSync(
    join(dir, "ca.cnf"),
    "[req]\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\n[ca]\n" +
      "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n" +
      "subjectKeyIdentifier=hash\n",
  );
  run(
    "req",
    "-new",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=Local RPC Fixture",
    "-config",
    "ca.cnf",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  const ca = read("ca.pem");
  function leaf(name: string, san: string, usage: string, trusted = true) {
    writeFileSync(
      join(dir, "leaf.cnf"),
      `subjectAltName=DNS:${san}\nbasicConstraints=critical,CA:FALSE\nextendedKeyUsage=${usage}\n` +
        "keyUsage=critical,digitalSignature\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\n",
    );
    run(
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      `/CN=${name}`,
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.csr`,
    );
    run(
      "x509",
      "-req",
      "-in",
      `${name}.csr`,
      "-days",
      "1",
      "-sha256",
      "-extfile",
      "leaf.cnf",
      "-out",
      `${name}.pem`,
      ...(trusted
        ? ["-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial"]
        : ["-signkey", `${name}.key`]),
    );
    return { ca, cert: read(`${name}.pem`), key: read(`${name}.key`) };
  }
  return {
    server: leaf("service", serviceIdentity, "serverAuth"),
    wrongServer: leaf("wrong-service", "*.localhost", "serverAuth"),
    client: leaf("runtime", runtimeIdentity, "clientAuth"),
    wrongClient: leaf("wrong-runtime", "wrong.localhost", "clientAuth"),
    untrustedClient: leaf("untrusted-runtime", runtimeIdentity, "clientAuth", false),
  };
}
