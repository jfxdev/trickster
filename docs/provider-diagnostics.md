# Provider diagnostics

Sign in to the embedded UI and open **Diagnostics**. Select a registered provider. The page works in
manual, managed and declarative plugin modes. It describes the version known to the running service.
Inspect a staged plugin's manifest through the plugin installation preview.

- **Manifest** checks the registered manifest against the SDK schema and compatibility range.
- **Probe health** makes one fresh call and reports the provider's status and timestamp. The circuit
  state is measured by the network governor independently of what a provider reports about itself.
- **Test search** takes a title and a supported category. It calls one provider for a single page of
  up to five results, or fewer if the manifest specifies a smaller limit. It returns a count and
  whether another page exists. It leaves release metadata and opaque cursors out of the response.
- **Calls since startup** counts attempts and successes and measures duration by operation, including
  regular provider calls. **Recent errors** holds up to ten failures per provider, newest first,
  including admission failures. Entries have an operation, time and typed code. The history and
  counters live in memory and start over on restart.
- **Reset circuit** clears ordinary failure state after cooldown, while both the provider and the
  source are idle. Queued calls count as pending work. Rate limits, challenge and access restrictions,
  and their automatic recovery probes stay in force until a probe succeeds, even if a probe fails
  for an ordinary reason. Reset leaves rate buckets, cache invalidations, history and metrics intact.
  A disabled, draining or stopped provider remains unavailable. Reset itself sends no source request.

Health and test search use the same provider queue, deadlines and scoped network limits as discovery
and resolution. A full queue or too many calls that have failed to return produce `UNAVAILABLE`.
Cancelling in the UI, leaving the page or disconnecting aborts a pending call. Trusted code that
ignores asynchronous cancellation still counts against the shared limit until it returns. See
[Provider execution](provider-execution.md) for the limits of in-process plugins.

## Swagger and HTTP

For scripts or Swagger **Administration**, use HTTP Basic with name `admin` and the operator
password. The same-origin UI uses its password session and CSRF token. Both scopes require HTTPS
unless the operator configured insecure local HTTP. The API key does not grant diagnostic access.

| Method and path                   | Use                                                                     |
| --------------------------------- | ----------------------------------------------------------------------- |
| `GET /admin/v1/diagnostics/{id}`  | Manifest validation, circuit status, counters and typed recent failures |
| `POST /admin/v1/diagnostics/{id}` | One diagnostic action. Include `X-Trickstarr-CSRF: 1`                   |

POST accepts `{"action":"health"}`, `{"action":"search","title":"The Paper Lighthouse","category":"movie"}`
or `{"action":"reset"}`. Its `200` body describes the operation outcome. Provider failures use
`kind: "failure"` with a stable code, an application message and any retry hint. Reset dispositions
include `reset`, `unchanged`, `busy`, `cooldown`, `protected` and `unavailable`. HTTP errors cover
authorization, invalid requests and unknown providers. Requests and responses contain no provider
configuration, upstream body, raw error text or arbitrary destination URL.
