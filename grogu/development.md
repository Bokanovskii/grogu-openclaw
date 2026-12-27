# Develop Alcove locally

Use a Mac with Git and Node 26.12.1. Install the Xcode Command Line Tools
if Git or a build asks for them. Install pnpm 12.15.0 through npm.
Neither repository needs production access for these checks. The app
repository is private: get read access before cloning it.

```sh
npm install --global pnpm@12.15.0
git clone --depth 1 --filter=blob:none https://github.com/Bokanovskii/grogu-openclaw.git
git clone --depth 1 https://github.com/Bokanovskii/Alcove.git
```

## Run the backend tests

From the directory that contains both checkouts, run:

```sh
cd grogu-openclaw
pnpm install --frozen-lockfile
npm ci --prefix grogu/member-runtime --ignore-scripts
node --experimental-test-module-mocks --import ./scripts/tsx.mjs --test grogu/protected/agents.test.ts
node scripts/check-grogu-docs.mjs
```

For API work, follow [isolated HTTP verification](protected/isolated-verification.md).
It runs the protected HTTP handlers on loopback with temporary state and
synthetic identities. It does not start the retired OpenClaw Gateway.

```sh
node --import ./scripts/tsx.mjs scripts/build-all.mts alcoveHost
bash grogu/protected/test-http-isolated.sh --preflight --file first-turn-http.test.ts
bash grogu/protected/test-http-isolated.sh --file first-turn-http.test.ts
```

## Run the app

From the app checkout, run:

```sh
pnpm install --frozen-lockfile
pnpm dev:scenarios
```

Open the local URL printed by Vite. Send a message to see a scripted reply.
Stop Vite with Control-C before running the browser test:

```sh
pnpm exec playwright install chromium
pnpm build
pnpm test tests/scenarios.spec.ts --workers=1
```

The app uses a synthetic API. The backend fixture runs separately. There is
no supported, credential-free mode that connects this app to the full backend.
Use an isolated service installation for same-origin sign-in, real model
replies, guest boot, push on a real device, and personal reader permissions.
Do not point the development app at production to replace those checks.

For changes that cross repositories, follow [the shared contract workflow](agent-workflow.md#pair-a-change-to-the-shared-contract).
