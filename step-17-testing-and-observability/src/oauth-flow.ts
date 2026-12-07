export function getOAuthAuthorizationRedirect(
  searchParams: URLSearchParams,
): string | null {
  if (
    searchParams.get("response_type") !== "code" ||
    !searchParams.has("client_id") ||
    !searchParams.has("redirect_uri")
  ) {
    return null;
  }

  return `/api/auth/oauth2/authorize?${searchParams.toString()}`;
}

export function getOAuthConsentQuery(
  searchParams: URLSearchParams,
): string | null {
  const signedParams = new Set([
    "sig",
    "ba_param",
    ...searchParams.getAll("ba_param"),
  ]);
  const query = new URLSearchParams(
    [...searchParams].filter(([key]) => signedParams.has(key)),
  ).toString();

  return query || null;
}
