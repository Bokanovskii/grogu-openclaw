---
summary: "FAQ: quick-start and first-run setup — install, onboard, auth, subscriptions, initial failures"
read_when:
  - New install, onboarding stuck, or first-run errors
  - Choosing auth and provider subscriptions
  - Cannot access docs.openclaw.ai, cannot open dashboard, install stuck
title: "FAQ: first-run setup"
sidebarTitle: "First-run FAQ"
---

Quick-start and first-run Q&A. For everyday operations, models, auth, sessions,
and troubleshooting see the main [FAQ](https://github.com/openclaw/openclaw/blob/main/docs/help/faq.md).

This page is an index. The first-run Q&A is documented on two pages, one per
reader job. Open the page that matches your task.

| Page                                                                                                                                | Read it when                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| [Quick start and first-run setup](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md)            | You are installing, onboarding, or hitting an error on the first run.              |
| [Providers, hardware, and hosting](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md) | You are picking provider auth or a model, or deciding what machine to run this on. |

## Where each section moved

Every anchor from the previous single-page version keeps its target here, so an
existing link such as
`/help/faq-first-run#why-am-i-seeing-http-429-ratelimiterror-from-anthropic`
still resolves. Each entry points at the page that now holds the content.

- <a id="quick-start-and-first-run-setup" />[Quick start and first-run setup](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#quick-start-and-first-run-setup)
- <a id="i-am-stuck" />[I am stuck](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#i-am-stuck)
- <a id="why-am-i-seeing-http-429-ratelimiterror-from-anthropic" />[Why am I seeing HTTP 429 rate_limit_error from Anthropic?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#why-am-i-seeing-http-429-ratelimiterror-from-anthropic)
- <a id="recommended-way-to-install-and-set-up-openclaw" />[Recommended way to install and set up OpenClaw](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#recommended-way-to-install-and-set-up-openclaw)
- <a id="i-am-stuck-fastest-way-to-get-unstuck" />[I am stuck, fastest way to get unstuck](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#i-am-stuck-fastest-way-to-get-unstuck)
- <a id="how-do-i-open-the-dashboard-after-onboarding" />[How do I open the dashboard after onboarding?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#how-do-i-open-the-dashboard-after-onboarding)
- <a id="how-do-i-authenticate-the-dashboard-on-localhost-vs-remote" />[How do I authenticate the dashboard on localhost vs remote?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#how-do-i-authenticate-the-dashboard-on-localhost-vs-remote)
- <a id="heartbeat-keeps-skipping-what-do-the-skip-reasons-mean" />[Heartbeat keeps skipping. What do the skip reasons mean?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#heartbeat-keeps-skipping-what-do-the-skip-reasons-mean)
- <a id="why-are-there-two-exec-approval-configs-for-chat-approvals" />[Why are there two exec approval configs for chat approvals?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#why-are-there-two-exec-approval-configs-for-chat-approvals)
- <a id="what-runtime-do-i-need" />[What runtime do I need?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#what-runtime-do-i-need)
- <a id="does-it-run-on-raspberry-pi" />[Does it run on Raspberry Pi?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#does-it-run-on-raspberry-pi)
- <a id="any-tips-for-raspberry-pi-installs" />[Any tips for Raspberry Pi installs?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#any-tips-for-raspberry-pi-installs)
- <a id="it-is-stuck-on-wake-up-my-friend-onboarding-will-not-hatch-what-now" />[It is stuck on wake up my friend / onboarding will not hatch. What now?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#it-is-stuck-on-wake-up-my-friend-onboarding-will-not-hatch-what-now)
- <a id="can-i-migrate-my-setup-to-a-new-machine-without-redoing-onboarding" />[Can I migrate my setup to a new machine without redoing onboarding?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#can-i-migrate-my-setup-to-a-new-machine-without-redoing-onboarding)
- <a id="where-do-i-see-what-is-new-in-the-latest-version" />[Where do I see what is new in the latest version?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#where-do-i-see-what-is-new-in-the-latest-version)
- <a id="cannot-access-docs-openclaw-ai-ssl-error" />[Cannot access docs.openclaw.ai (SSL error)](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#cannot-access-docs-openclaw-ai-ssl-error)
- <a id="difference-between-stable-and-beta" />[Difference between stable and beta](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#difference-between-stable-and-beta)
- <a id="how-do-i-install-the-beta-version-and-what-is-the-difference-between-beta-and-dev" />[How do I install the beta version and what is the difference between beta and dev?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#how-do-i-install-the-beta-version-and-what-is-the-difference-between-beta-and-dev)
- <a id="how-do-i-try-the-latest-bits" />[How do I try the latest bits?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#how-do-i-try-the-latest-bits)
- <a id="how-long-does-install-and-onboarding-usually-take" />[How long does install and onboarding usually take?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#how-long-does-install-and-onboarding-usually-take)
- <a id="installer-stuck-how-do-i-get-more-feedback" />[Installer stuck? How do I get more feedback?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#installer-stuck-how-do-i-get-more-feedback)
- <a id="windows-install-says-git-not-found-or-openclaw-not-recognized" />[Windows install says git not found or openclaw not recognized](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#windows-install-says-git-not-found-or-openclaw-not-recognized)
- <a id="windows-exec-output-shows-garbled-chinese-text-what-should-i-do" />[Windows exec output shows garbled Chinese text - what should I do?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#windows-exec-output-shows-garbled-chinese-text-what-should-i-do)
- <a id="the-docs-did-not-answer-my-question-how-do-i-get-a-better-answer" />[The docs did not answer my question - how do I get a better answer?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#the-docs-did-not-answer-my-question-how-do-i-get-a-better-answer)
- <a id="how-do-i-install-openclaw-on-linux" />[How do I install OpenClaw on Linux?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#how-do-i-install-openclaw-on-linux)
- <a id="how-do-i-install-openclaw-on-a-vps" />[How do I install OpenClaw on a VPS?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#how-do-i-install-openclaw-on-a-vps)
- <a id="where-are-the-cloud-vps-install-guides" />[Where are the cloud/VPS install guides?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#where-are-the-cloud-vps-install-guides)
- <a id="can-i-ask-openclaw-to-update-itself" />[Can I ask OpenClaw to update itself?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#can-i-ask-openclaw-to-update-itself)
- <a id="what-does-onboarding-actually-do" />[What does onboarding actually do?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#what-does-onboarding-actually-do)
- <a id="do-i-need-a-claude-or-openai-subscription-to-run-this" />[Do I need a Claude or OpenAI subscription to run this?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#do-i-need-a-claude-or-openai-subscription-to-run-this)
- <a id="can-i-use-claude-max-subscription-without-an-api-key" />[Can I use Claude Max subscription without an API key?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#can-i-use-claude-max-subscription-without-an-api-key)
- <a id="do-you-support-claude-subscription-auth-claude-pro-or-max" />[Do you support Claude subscription auth (Claude Pro or Max)?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/quick-start.md#do-you-support-claude-subscription-auth-claude-pro-or-max)
- <a id="why-am-i-seeing-http-429-rate-limit-error-from-anthropic" />[Why am I seeing HTTP 429 rate_limit_error from Anthropic?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#why-am-i-seeing-http-429-rate-limit-error-from-anthropic)
- <a id="is-aws-bedrock-supported" />[Is AWS Bedrock supported?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#is-aws-bedrock-supported)
- <a id="how-does-codex-auth-work" />[How does Codex auth work?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#how-does-codex-auth-work)
- <a id="why-does-openclaw-still-mention-legacy-openai-codex-prefix" />[Why does OpenClaw still mention legacy OpenAI Codex prefix?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#why-does-openclaw-still-mention-legacy-openai-codex-prefix)
- <a id="why-can-codex-oauth-limits-differ-from-chatgpt-web" />[Why can Codex OAuth limits differ from ChatGPT web?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#why-can-codex-oauth-limits-differ-from-chatgpt-web)
- <a id="do-you-support-openai-subscription-auth-codex-oauth" />[Do you support OpenAI subscription auth (Codex OAuth)?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#do-you-support-openai-subscription-auth-codex-oauth)
- <a id="can-i-use-gemini-cli-or-antigravity-oauth" />[Can I use Gemini CLI or Antigravity OAuth?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#can-i-use-gemini-cli-or-antigravity-oauth)
- <a id="is-a-local-model-ok-for-casual-chats" />[Is a local model OK for casual chats?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#is-a-local-model-ok-for-casual-chats)
- <a id="how-do-i-keep-hosted-model-traffic-in-a-specific-region" />[How do I keep hosted model traffic in a specific region?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#how-do-i-keep-hosted-model-traffic-in-a-specific-region)
- <a id="do-i-have-to-buy-a-mac-mini-to-install-this" />[Do I have to buy a Mac Mini to install this?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#do-i-have-to-buy-a-mac-mini-to-install-this)
- <a id="do-i-need-a-mac-mini-for-imessage-support" />[Do I need a Mac mini for iMessage support?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#do-i-need-a-mac-mini-for-imessage-support)
- <a id="if-i-buy-a-mac-mini-to-run-openclaw-can-i-connect-it-to-my-macbook-pro" />[If I buy a Mac mini to run OpenClaw, can I connect it to my MacBook Pro?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#if-i-buy-a-mac-mini-to-run-openclaw-can-i-connect-it-to-my-macbook-pro)
- <a id="can-i-use-bun" />[Can I use Bun?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#can-i-use-bun)
- <a id="telegram-what-goes-in-allowfrom" />[Telegram: what goes in allowFrom?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#telegram-what-goes-in-allowfrom)
- <a id="can-multiple-people-use-one-whatsapp-number-with-different-openclaw-instances" />[Can multiple people use one WhatsApp number with different OpenClaw instances?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#can-multiple-people-use-one-whatsapp-number-with-different-openclaw-instances)
- <a id="can-i-run-a-fast-chat-agent-and-an-opus-for-coding-agent" />[Can I run a "fast chat" agent and an "Opus for coding" agent?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#can-i-run-a-fast-chat-agent-and-an-opus-for-coding-agent)
- <a id="does-homebrew-work-on-linux" />[Does Homebrew work on Linux?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#does-homebrew-work-on-linux)
- <a id="difference-between-the-hackable-git-install-and-npm-install" />[Difference between the hackable git install and npm install](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#difference-between-the-hackable-git-install-and-npm-install)
- <a id="can-i-switch-between-npm-and-git-installs-later" />[Can I switch between npm and git installs later?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#can-i-switch-between-npm-and-git-installs-later)
- <a id="should-i-run-the-gateway-on-my-laptop-or-a-vps" />[Should I run the Gateway on my laptop or a VPS?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#should-i-run-the-gateway-on-my-laptop-or-a-vps)
- <a id="how-important-is-it-to-run-openclaw-on-a-dedicated-machine" />[How important is it to run OpenClaw on a dedicated machine?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#how-important-is-it-to-run-openclaw-on-a-dedicated-machine)
- <a id="what-are-the-minimum-vps-requirements-and-recommended-os" />[What are the minimum VPS requirements and recommended OS?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#what-are-the-minimum-vps-requirements-and-recommended-os)
- <a id="can-i-run-openclaw-in-a-vm-and-what-are-the-requirements" />[Can I run OpenClaw in a VM and what are the requirements?](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-first-run/providers-and-hosting.md#can-i-run-openclaw-in-a-vm-and-what-are-the-requirements)

## Related

- [FAQ](https://github.com/openclaw/openclaw/blob/main/docs/help/faq.md) - the main FAQ (models, sessions, gateway, security, more)
- [Models FAQ](https://github.com/openclaw/openclaw/blob/main/docs/help/faq-models.md) - model defaults, selection, aliases, switching, failover, and auth profiles
- [Install overview](/install)
- [Getting started](/start/getting-started)
- [Troubleshooting](https://github.com/openclaw/openclaw/blob/main/docs/help/troubleshooting.md)
