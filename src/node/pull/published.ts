// A comment may belong to a draft visible only to the service account.
// Never pass its text to another client or include it in a model prompt.
export function published<T extends { pull_request_review_id?: number | null }>(
  comments: T[],
  reviews: { id: number; state: string }[]
) {
  const states = new Map(reviews.map((r) => [r.id, r.state]));
  return comments.filter((comment) => {
    const id = comment.pull_request_review_id;
    if (id == null) return true;
    const state = states.get(id);
    if (state === "PENDING") return false;
    if (
      !state ||
      !["COMMENTED", "APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(
        state
      )
    )
      throw Error("Incomplete review history");
    return true;
  });
}
