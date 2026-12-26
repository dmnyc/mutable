import { redirect } from "next/navigation";

// Keep the legacy hyphenated /zombie-check route working by redirecting to
// the canonical /zombiecheck route with the query (e.g. ?npub=…) intact.
export default async function ZombieCheckLegacyRedirectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === "string") qs.set(key, value);
  }
  const query = qs.toString();
  redirect(`/zombiecheck${query ? `?${query}` : ""}`);
}
