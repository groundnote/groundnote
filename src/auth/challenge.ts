/** RFC 9728 metadata document of the public listener. */
export function resourceMetadataUrl(publicUrl: string): string {
  return `${publicUrl}/.well-known/oauth-protected-resource`;
}

/** `WWW-Authenticate` value sent with every 401 of the public listener. */
export function bearerChallenge(publicUrl: string): string {
  return `Bearer resource_metadata="${resourceMetadataUrl(publicUrl)}"`;
}
