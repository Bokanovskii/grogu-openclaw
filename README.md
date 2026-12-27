# Alcove backend

Alcove is a private, self-hosted AI assistant for one owner and their friends and family.
Members chat, schedule automations, follow Research topics, and keep memory and files in one place.
This repository is the server. It keeps each member's data separate and runs the assistant on hardware that the owner controls.

The web app is in [Bokanovskii/Alcove](https://github.com/Bokanovskii/Alcove), which is a private repository.

## How it works

```mermaid
flowchart LR
  App[Alcove web app] --> API[Protected API]
  API --> Store[(Storage)]
  API --> Worker[Copilot SDK session in a Linux VM]
  Scheduler[Automation scheduler] --> Worker
```

- The API signs members in, checks access, and streams replies.
- Each chat runs in a native Copilot SDK session, inside an isolated Linux virtual machine.
- Automations run on a schedule as regular chats.
- Replies continue and save when the browser disconnects.

## Develop and test

Use Node 26.12.1 and pnpm 12.15.0. The history is large, so clone without old file contents:

```sh
git clone --filter=blob:none https://github.com/Bokanovskii/grogu-openclaw.git
cd grogu-openclaw
pnpm install --frozen-lockfile
npm ci --prefix grogu/member-runtime --ignore-scripts
```

Run one focused test file:

```sh
node --experimental-test-module-mocks --import ./scripts/tsx.mjs --test grogu/protected/agents.test.ts
```

Check the Alcove documentation:

```sh
node scripts/check-grogu-docs.mjs
```

The tests use synthetic data. They need no account and no running service.
On macOS, [isolated HTTP verification](grogu/protected/isolated-verification.md) tests the whole API on the loopback network.

## Layout

| Path                                                       | Contents                                         |
| ---------------------------------------------------------- | ------------------------------------------------ |
| [`grogu/protected/`](grogu/protected/)                     | API, sign-in, chats, storage, and automations    |
| [`grogu/member-runtime/`](grogu/member-runtime/)           | Virtual machine image and Copilot SDK turns      |
| [`grogu/plugins/`](grogu/plugins/)                         | Research topics, travel, and other plugins       |
| [`grogu/deploy/`](grogu/deploy/)                           | macOS installation and release tools             |
| [`packages/gateway-protocol/`](packages/gateway-protocol/) | API types and validators shared with the web app |
| [`packages/widget-host/`](packages/widget-host/)           | Sandbox host for interactive widgets             |

Most other folders come from OpenClaw.

## Read more

- [Product direction](grogu/product-direction.md): goals and standing decisions
- [Runtime guide](grogu/protected/README.md): index of API contracts and operating guides
- [Automation architecture](grogu/automation-architecture.md): how ongoing research and scheduled runs work
- [Agent workflow](grogu/agent-workflow.md): changes that span both repositories

## Credits and license

Alcove began as a fork of [OpenClaw](https://github.com/openclaw/openclaw) and still uses parts of it.
The code is available under the [MIT License](LICENSE). See also the [third-party notices](THIRD_PARTY_NOTICES.md).
