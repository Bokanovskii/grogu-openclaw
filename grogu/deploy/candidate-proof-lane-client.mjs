// The candidate proof lane's HTTP client. It follows the protected Alcove contract: capability
// headers, and If-Match with the current version on every delete. candidate-proof-lane-client.test.ts
// runs it against the real route handlers.
export const candidateLaneCapabilities = [
  "activity-details-v1",
  "activity-timing-v1",
  "automation-conversations-v1",
  "automation-delete-run-chats-v1",
  "automation-results-v1",
  "automation-runs-v1",
  "side-chats-v1",
].join(",");

/** @param {{ base: string; origin: string; token: string; fetch?: typeof fetch }} options */
export function createCandidateLaneClient({ base, origin, token, fetch: fetchImpl = fetch }) {
  /** @type {string | undefined} */
  let profile;
  /** @param {string} route @param {RequestInit} [init] */
  async function api(route, init = {}) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("Origin", origin);
    headers.set("X-Alcove-Capabilities", candidateLaneCapabilities);
    if (profile) {
      headers.set("X-Grogu-Profile", profile);
    }
    if (init.body) {
      headers.set("Content-Type", "application/json");
    }
    const response = await fetchImpl(`${base}${route}`, { ...init, headers, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`${init.method ?? "GET"} ${route.split("?")[0]} -> HTTP ${response.status}`);
    }
    return response.status === 204 ? undefined : response;
  }
  /** @param {string} route @param {RequestInit} [init] */
  const json = async (route, init) => await (await api(route, init))?.json();
  /** @param {unknown} body */
  const post = (body) => ({ method: "POST", body: JSON.stringify(body) });

  return {
    async signIn() {
      profile = (await json("/me")).user.id;
      return profile;
    },
    /** @param {string} title @returns {Promise<string>} */
    async newChat(title) {
      return (await json("/chats", post({ title }))).chat.id;
    },
    /** @param {string} parentId @returns {Promise<string>} */
    async newSideChat(parentId) {
      return (
        await json(
          `/chats/${parentId}/side`,
          post({ requestId: crypto.randomUUID(), title: "Side" }),
        )
      ).chat.id;
    },
    /** @returns {Promise<string>} */
    async mainChat() {
      return (await json("/conversations/main")).chatId;
    },
    /** @returns {Promise<any[]>} */
    async chats() {
      return (await json("/chats")).chats;
    },
    /** @param {string} id */
    async chat(id) {
      return (await json(`/chats/${id}`)).chat;
    },
    /** Deleting a parent also deletes its side chats. @param {string} id */
    async deleteChat(id) {
      const { version } = (await json(`/chats/${id}`)).chat;
      await api(`/chats/${id}`, { method: "DELETE", headers: { "If-Match": version } });
    },
    /** @param {Record<string, unknown>} definition */
    async createAutomation(definition) {
      return (await json("/automations", post(definition))).automation;
    },
    /** @param {{ id: string; version: string }} automation @returns {Promise<string>} */
    async runAutomation(automation) {
      return (
        await json(`/automations/${automation.id}/run`, {
          method: "POST",
          headers: { "If-Match": automation.version },
        })
      ).runId;
    },
    /** @param {string} id @returns {Promise<any[]>} */
    async automationRuns(id) {
      return (await json(`/automations/${id}/runs`)).runs;
    },
    /** Deletes the automation and its run chats. @param {string} id */
    async deleteAutomation(id) {
      const { version } = (await json(`/automations/${id}`)).automation;
      await api(`/automations/${id}?deleteRunChats=true`, {
        method: "DELETE",
        headers: { "If-Match": version },
      });
    },
    /** Streams one turn and records first-token time, finished tools and the outcome. */
    async turn(
      /** @type {string} */ chatId,
      /** @type {string} */ text,
      /** @type {string} */ model,
    ) {
      const started = performance.now();
      const response = await api(`/chats/${chatId}/turns`, {
        ...post({ provider: "github-copilot", model, text, timeZone: "America/Los_Angeles" }),
      });
      /** @type {{ firstDeltaMs?: number; tools: { kind: string; tool?: string; status: string }[]; text: string; outcome: string }} */
      const result = { firstDeltaMs: undefined, tools: [], text: "", outcome: "incomplete" };
      let buffered = "";
      for await (const chunk of /** @type {ReadableStream<Uint8Array>} */ (
        response.body
      ).pipeThrough(new TextDecoderStream())) {
        buffered += chunk;
        let index;
        while ((index = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, index).trim();
          buffered = buffered.slice(index + 1);
          if (!line) {
            continue;
          }
          const event = JSON.parse(line);
          if (event.type === "delta") {
            result.firstDeltaMs ??= Math.round(performance.now() - started);
            result.text += event.text;
          } else if (event.type === "activity" && event.status !== "running") {
            result.tools.push({ kind: event.kind, tool: event.tool, status: event.status });
          } else if (event.type === "done" || event.type === "error") {
            result.outcome = event.type === "done" ? "done" : `error:${event.code ?? "unknown"}`;
          }
        }
      }
      return result;
    },
  };
}
