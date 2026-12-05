// Local-only fork: space rosters were the cloud workspace's member list. With
// no account there is no roster — every query resolves to null, which the
// consumers already render as "no member names to show".
import type { TeamMember } from "../types/electron";

/** No shared space exists to fetch a roster for. */
export function fetchSpaceRoster(_cloudSpaceId: string): Promise<TeamMember[]> {
  return Promise.resolve([]);
}

export function useSpaceRoster(_cloudSpaceId: string | null): Map<string, TeamMember> | null {
  return null;
}
