# Alcove product direction

These are the product goals and standing decisions for Alcove. Use them to
design and review changes in this repository and in the Alcove frontend. Code
and runbooks say how Alcove works now. This page says what it should become.

If a change conflicts with this page, change the design or get the owner's
decision first. When the owner makes a new decision, update this page in the
same pull request and remove the old rule.

## Goals

1. Alcove is a private, always-on personal assistant. It replaces the personal
   Grogu Gateway.
2. Reliability and low latency come before new features.
3. iPhone is the main device. Every screen must also work well on a computer.

## Feel

- Respond to a tap before slow work starts. Use one shared motion system.
- Check changed screens with representative content. Use approved real
  content for the final check. Use the iOS Simulator or a device when the
  change depends on the keyboard or system controls.

## Design

- Keep designs simple. Remove a special case before you add a setting, field,
  or guard. Delete the old path in the change that replaces it.
- Fix forward. Do not add rollbacks, compatibility code, or imports of old data.
- Use one runtime and one session builder for every member, chat, side chat,
  Main, and automation. Main is a regular chat that also shows automation posts.
- Use the native Copilot SDK feature when one exists.
- A shared chat is fully shared. It has no special rules.
- Use plain sign-in checks for each member. One member never sees another
  member's data unless it was shared.
- Follow the [rules for prompts and tool text](agent-workflow.md#change-prompts-and-tool-text).

## Speed and limits

- Each active member always has one warm worker ready for a new chat. A change
  of model, reasoning, or context size keeps that worker. Automations do not
  use warm workers.
- Sending is never blocked while a reply runs.
- Turns and tools have no time limit, and workers have no fixed memory limit.
- Alcove stays fast as chats, topics, and automations grow. Give every store,
  tool result, and prompt part a size limit. When a result leaves something
  out, say so and tell how to get it. Do not rely on cleanup jobs.
- The work to start and finish a reply, and to draw new text, does not grow with
  the length of the chat. Test this by counting work, such as bytes read or
  views drawn, on a small and a 10 times larger chat. Do not test milliseconds.

## Answer quality

- Give complete, correct answers. Check saved results and tool outcomes.
  A successful run status alone does not prove that the facts were read.
- A speed improvement never cuts a result or removes a tool. If an expected
  tool is missing, the reply continues and shows a small note.
- Compare what the model sees, the tools it can use, and what the member gets
  before and after a speed or size change.

## Failures and telemetry

- Record every failure with a specific reason. A failure without one is a bug.
- Show the member a specific message in plain words.
- Make each run traceable from start to finish. Use the
  [shared telemetry store](protected/telemetry-storage.md#record-new-behavior).

## Automations and research topics

- Automations run as regular chats and can use all of the member's topics. An
  isolated automation uses no topics or personal connections.
- Automations match evidence to topics with small searches, never a full topic list.
- The member owns what to check, when to notify, and when to stop. The run and
  member can edit How to check. Only the member can undo edits. Published
  automations show followers the current method. The method cannot override
  the member's rules. Managed automations do not use it.
- Each run starts without the last run's chat history. Automation notes carry
  progress, comparison values, and what earlier runs reported. Notes stay
  private to the automation. New findings go in matching Research topics when
  the run has access to them.
- A run stopped by a release starts again once from the beginning. It has no
  checkpoints. We rejected resuming mid-run because it complicates recovery
  and can repeat work whose result was never saved.
- Chats and automations find and propose topics. Research triages, follows, and
  updates them, and closes them when they are finished.
- Personal Connections checks new mail and texts against every active topic, no
  matter who added it. It can merge duplicates and close finished topics.
- Scheduled checks that members create stay. They give the member control over
  how and when to check a topic.
  A topic has one routine checker: its enabled scheduled check, or Research
  when it has none. Even repeated failures leave the topic with the scheduled
  check. Pausing, finishing, or deleting the check returns it to Research.
  Chats and automations can still add evidence, merge, and
  close topics. Research can close topics past their deadlines.
  Research starts with the most urgent due topics. A paced scheduled check
  starts with its oldest due topics. Both record completed checks even without
  a finding. The next due time is a hint, not a deadline. Fixed and manual runs
  can see all assigned topics.
  If an automation already checks an active topic, it checks new topics that
  it adds. The member can change the checker.
- A post covers one topic.

## Files and pages

- Chat files are ordinary files in one folder for each chat. Do not copy or
  sync them.
- Files open inside Alcove. A full-screen HTML page opens like a hosted web page.
  HTML pages can run scripts, but they never have access to Alcove's sign-in or
  chats.
- The model does not attach a file that the member did not ask for.

## Proof

- Each fixed bug gets a small, fast regression test.
- A reported bug is fixed only when the item that failed works in production.
- Check each screen change in WebKit at a phone width of 390 pixels.
