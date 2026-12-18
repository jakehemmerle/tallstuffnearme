# Analytics

Production writes first-party JSON events to the application journal. A local
DuckDB in the production container imports events every five minutes. See
`~/ws/docs/incus-web.md` for access and checks. There are no offsite backups.
The historical cloud export is part of the same events table.

## Event Model

The browser sets a long-lived `tsnm_visitor_id` cookie and a per-tab
`tsnm_session_id` in `sessionStorage`. Analytics only runs on production hosts.
Staging and local development do not emit product analytics.

Frontend events:

- `page_view`
- `session_end`
- `object_detail_open`
- `google_maps_click`
- `filter_toggle`

Backend events:

- `objects_search`

All events include `eventNamespace="tallstuffnearme.analytics"`, `eventName`,
`visitorId`, `sessionId`, `userAgent`, `isLikelyBot`, and event-specific
payload fields. Search location context is rounded to 3 decimal places.

## Event counts

```sql
SELECT source, event_name, count(*) FROM events GROUP BY ALL ORDER BY 1,2;
```
