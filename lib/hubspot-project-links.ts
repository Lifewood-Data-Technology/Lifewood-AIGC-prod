// Many-to-one Spec §4 and §11.10: the one place the pages ask "which HubSpot Project does this AIGC project belong to".
// A one-to-one link names its project in `projectId`; a shared HubSpot Project lists the account's own linked projects in
// `boundProjects`. Ticket links are a different question (they are filtered by their own `projectId`) and are not asked here.

type BoundProject = { readonly projectId: string; readonly autoTicket?: boolean };
/** The fields of a Project link the lookups need; the workbench summary's entries have them, and so do loosely typed copies. */
export type ProjectLinkLike = {
  readonly projectId: string | null;
  readonly boundProjects?: readonly BoundProject[];
  readonly id?: string; readonly name?: string | null; readonly externalProjectId?: string | null;
};
type SummaryLike<L extends ProjectLinkLike> = { readonly projectLinks?: readonly L[] } | null | undefined;

/** The HubSpot Project an AIGC project is linked to, one-to-one or as one of several; null when it has none. */
export function hubspotProjectLinkFor<L extends ProjectLinkLike>(summary: SummaryLike<L>, projectId: unknown): L | null {
  const id = projectId == null ? "" : String(projectId);
  if (!id) return null;
  return (summary?.projectLinks ?? []).find(link => link.projectId === id || (link.boundProjects ?? []).some(bound => bound.projectId === id)) ?? null;
}
/** The Tickets of a project's own HubSpot Project that are waiting to be linked by hand (the "link a historical Ticket"
 * dialog). Only a one-to-one link has them: the Tickets of a shared Project belong to several projects and are sorted on
 * its own page, so a shared link answers with none whatever the summary carries. */
export function hubspotPendingProjectTickets<L extends ProjectLinkLike & { readonly pendingTicketIds?: readonly string[] }>(summary: SummaryLike<L>, projectId: unknown): readonly string[] {
  const link = hubspotProjectLinkFor(summary, projectId);
  return link && link.projectId != null && link.projectId === String(projectId ?? "") ? link.pendingTicketIds ?? [] : [];
}
/** Whether Tickets are created by themselves for this project on its shared HubSpot Project; null when that does not apply. */
export function hubspotProjectAutoTicket(link: ProjectLinkLike | null, projectId: unknown): boolean | null {
  const bound = (link?.boundProjects ?? []).find(item => item.projectId === String(projectId ?? ""));
  return bound?.autoTicket ?? null;
}
/** What the project list searches by for a linked project: the HubSpot Project's name (hidden while a change of its
 * company waits for a review) and its ID. */
export function hubspotProjectSearchText(summary: SummaryLike<ProjectLinkLike>, projectId: unknown): string {
  const link = hubspotProjectLinkFor(summary, projectId);
  return link ? [link.name, link.externalProjectId].filter(Boolean).join(" ") : "";
}

export const HUBSPOT_FILTER_UNLINKED = "hubspot:unlinked";
/** The HubSpot Projects that at least one of the given AIGC projects is linked to, for the list's filter. */
export function hubspotProjectFilterOptions(summary: SummaryLike<ProjectLinkLike>, projectIds: readonly unknown[]): { id: string; name: string | null; externalProjectId: string | null }[] {
  const seen = new Map<string, { id: string; name: string | null; externalProjectId: string | null }>();
  for (const projectId of projectIds) {
    const link = hubspotProjectLinkFor(summary, projectId);
    if (link?.id && !seen.has(link.id)) seen.set(link.id, { id: link.id, name: link.name ?? null, externalProjectId: link.externalProjectId ?? null });
  }
  return [...seen.values()].sort((a, b) => String(a.name ?? a.externalProjectId ?? "").localeCompare(String(b.name ?? b.externalProjectId ?? "")));
}
/**
 * `filter`: "" (everything), HUBSPOT_FILTER_UNLINKED, or the ID of a Project link.
 * `known`: the account is told this project's HubSpot Project (R6.5: of a shared Project it is told its own projects
 * only). A project it is not told about is neither linked nor "not linked".
 */
export function matchesHubSpotProjectFilter(summary: SummaryLike<ProjectLinkLike>, projectId: unknown, filter: string, known = true): boolean {
  if (!filter) return true;
  const link = hubspotProjectLinkFor(summary, projectId);
  return filter === HUBSPOT_FILTER_UNLINKED ? !link && known : link?.id === filter;
}
