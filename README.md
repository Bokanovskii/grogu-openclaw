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

## Get started

- [Develop and test locally](grogu/development.md)
- [Set up a self-hosted backend](grogu/protected/setup.md)
- [Contribute to the backend](CONTRIBUTING.md)
- [Handle security reports](SECURITY.md)

## Layout

| Path                                                       | Contents                                         |
| ---------------------------------------------------------- | ------------------------------------------------ |
| [`grogu/protected/`](grogu/protected/)                     | API, sign-in, chats, storage, and automations    |
| [`grogu/member-runtime/`](grogu/member-runtime/)           | Virtual machine image and Copilot SDK turns      |
| [`grogu/plugins/`](grogu/plugins/)                         | Research topics, travel, and other plugins       |
| [`grogu/deploy/`](grogu/deploy/)                           | macOS installation and release tools             |
| [`packages/gateway-protocol/`](packages/gateway-protocol/) | API types and validators shared with the web app |
| [`packages/widget-host/`](packages/widget-host/)           | Sandbox host for interactive widgets             |

Start in `grogu/` for Alcove behavior. Shared code and older OpenClaw tools
remain in the other folders while the backend still needs them.

| Folder                       | What it contains                                                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [`grogu/`](grogu/)           | Alcove service, guest runtime, plugins, deployment, and operating guides                                                             |
| [`src/`](src/)               | Shared backend code for configuration, models, agents, storage, and plugins. It also holds inherited Gateway, CLI, and channel code. |
| [`packages/`](packages/)     | Workspace libraries, including the protocol and widget packages that the web app consumes                                            |
| [`extensions/`](extensions/) | Bundled plugins, inherited tools and providers, and synthetic QA fixtures                                                            |
| [`docs/`](docs/)             | Shared technical contracts and retained OpenClaw reference material                                                                  |
| [`scripts/`](scripts/)       | Build, test, and repository tools                                                                                                    |
| [`test/`](test/)             | Shared test fixtures, harnesses, and suite configuration                                                                             |
| [`config/`](config/)         | Repository tool settings, test inventories, and check limits                                                                         |
| [`patches/`](patches/)       | Patches that pnpm applies to dependencies                                                                                            |
| [`security/`](security/)     | Rules used by the repository source scanner                                                                                          |
| [`git-hooks/`](git-hooks/)   | Local Git hooks                                                                                                                      |
| [`.github/`](.github/)       | Continuous integration and templates                                                                                                 |
| [`.agents/`](.agents/)       | Contributor agent skills, not skills that Alcove gives to members                                                                    |

The bundled channel catalogs contain only `qa-channel`, the synthetic transport
for tests. The separate install catalog lists external plugins, not bundled code.
Crabline QA needs a candidate checkout with its channel plugins.
Use `--channel-driver qa-channel` in this checkout.

## Read more

- [Product direction](grogu/product-direction.md): goals and standing decisions
- [Runtime guide](grogu/protected/README.md): index of API contracts and operating guides
- [Automation architecture](grogu/automation-architecture.md): how ongoing research and scheduled runs work
- [Agent workflow](grogu/agent-workflow.md): changes that span both repositories

## Credits and license

The Alcove backend began as a fork of [OpenClaw](https://github.com/openclaw/openclaw) and still uses parts of it.
The code is available under the [MIT License](LICENSE). See also the [third-party notices](THIRD_PARTY_NOTICES.md).
