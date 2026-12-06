const publicTierEndpoints = new Set([
  "https://api.individual.githubcopilot.com",
  "https://api.business.githubcopilot.com",
  "https://api.enterprise.githubcopilot.com",
]);

export function isPublicCopilotAccountEndpoint(baseUrl: string): boolean {
  return publicTierEndpoints.has(baseUrl);
}
