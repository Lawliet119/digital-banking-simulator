/**
 * BL-474: the current conclusion of an alert is the latest generation of `graph_alert_reviews`; a latest row
 * `REOPENED` means no conclusion (the alert reads OPEN, with no reviewer). Joined as `r` with the columns
 * the readers used before generations: `status`, `reviewed_by`, `note`, `reviewed_at`.
 * Needs the alert aliased `a`.
 */
export const CURRENT_REVIEW_JOIN = `LEFT JOIN LATERAL (
    SELECT latest.status, latest.reviewed_by, latest.note, latest.reviewed_at
      FROM (SELECT rv.status, rv.reviewed_by, rv.note, rv.reviewed_at
              FROM public.graph_alert_reviews rv
             WHERE rv.alert_id = a.id
             ORDER BY rv.generation DESC
             LIMIT 1) latest
     WHERE latest.status <> 'REOPENED'
  ) r ON true`;

/**
 * Appends the next conclusion of alert `$1` (`$2` status, `$3` operator, `$4` note) when the latest row's status
 * is one of `$5` (`NONE` standing for "no row yet"). Returns no row when the state does not allow it or when a
 * concurrent writer took the generation first (`UNIQUE (alert_id, generation)`): the caller answers 409.
 */
export const APPEND_REVIEW_SQL = `INSERT INTO public.graph_alert_reviews(alert_id, status, reviewed_by, note, generation)
SELECT $1::bigint, $2, $3::uuid, $4, COALESCE(MAX(rv.generation) + 1, 0)
  FROM public.graph_alert_reviews rv
 WHERE rv.alert_id = $1::bigint
HAVING COALESCE((array_agg(rv.status ORDER BY rv.generation DESC))[1], 'NONE') = ANY($5::text[])
ON CONFLICT (alert_id, generation) DO NOTHING
RETURNING reviewed_at`;
