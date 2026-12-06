# API

| Endpoint | Description |
|---|---|
| `GET /healthz` | `{"status":"ok"}`, for load balancers and health checks |
| `GET /api/meta` | Edition, format version, limits, categories and presets |
| `POST /api/validate` | Checks any file; returns `{ ok, type, errors, normalized }` |
| `POST /api/export?scope=components\|rack\|session` | Takes the current session and returns the requested file as a download. For a rack, add `&rack=<id>`. |
