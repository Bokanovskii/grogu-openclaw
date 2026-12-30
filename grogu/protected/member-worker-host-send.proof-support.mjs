/**
 * @param {Extract<import("./member-worker-contract.js").NativeSessionFrame, { type: "open" }>} frame
 */
export function withoutProofGithub(frame) {
  const offline = { ...frame, github: null };
  delete offline.githubSearchStartup;
  return offline;
}
