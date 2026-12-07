# api-configuration Specification

## Purpose

This capability covers how Memoria.Api is configured and started: the `Memoria` options section and its sources, the machine-local settings file, the checks that stop the host on a bad configuration, the default listen address, and the `--health-check` command-line switch used as the container health check. The code lives in `src/Memoria.Api/Configuration/` (`MemoriaOptions.cs`, `MemoriaOptionsValidator.cs`, `LocalSettings.cs`), `src/Memoria.Api/Hosting/HealthProbe.cs`, `src/Memoria.Api/Program.cs` and `src/Memoria.Api/appsettings*.json`. What each auth option does at run time is in `api-authentication`, `api-key-management`, `api-rate-limits` and `api-audit-log`; what the sidecar, search, MCP and ingest options do is in those capabilities' own specs. The `--bootstrap-admin-key` switch is in `api-key-management`.

## Requirements

### Requirement: One options section with standard precedence
All Memoria settings SHALL bind from the `Memoria` configuration section, with the children `Sidecar`, `Search`, `Mcp`, `Auth` and `Ingest`. Values SHALL come from `appsettings.json`, then `appsettings.{Environment}.json`, then `appsettings.local.json`, then environment variables, then command-line switches, each later source overriding earlier ones. Environment variables SHALL use `__` as the separator, for example `Memoria__Sidecar__Secret`.

#### Scenario: Environment beats the local file
- **WHEN** `appsettings.local.json` sets `Memoria:Sidecar:Secret` to `local` and the environment sets `Memoria__Sidecar__Secret` to `env`
- **THEN** the secret in effect is `env`

#### Scenario: Local file beats committed files
- **WHEN** `appsettings.json` sets `Memoria:Sidecar:BaseUrl` and `appsettings.local.json` sets a different value
- **THEN** the local file's value is in effect

### Requirement: Machine-local settings file
The host SHALL read an optional `appsettings.local.json` from its content root, placed directly after the last `appsettings*.json` source. A missing file SHALL NOT be an error. When there are no other JSON sources, the local file SHALL be the first source. The file SHALL be watched, so an edit is read again while the host runs.

#### Scenario: Missing local file
- **WHEN** no `appsettings.local.json` exists
- **THEN** the host starts normally

#### Scenario: Edited while running
- **WHEN** `appsettings.local.json` is edited while the host runs
- **THEN** the configuration reflects the new value

### Requirement: Invalid configuration stops the host
The host SHALL validate the `Memoria` options at startup and SHALL refuse to start on any failure, reporting every failing rule with a message that names the key. It SHALL never start half-configured.

#### Scenario: Several failures
- **WHEN** `Memoria:Search:MaxLimit` is 0 and `Memoria:Auth:RateLimit:PermitLimit` is 0
- **THEN** startup fails, and the error names both `Memoria:Search:MaxLimit` and `Memoria:Auth:RateLimit:PermitLimit`

### Requirement: Authentication mode validation
`Memoria:Auth:Mode` SHALL be exactly `ApiKey` or `Disabled`, case-sensitive, and SHALL default to `ApiKey`. Any other value, including `1`, `disabled`, ` Disabled `, `ApiKey,Disabled` and an empty value, SHALL stop the host with `Memoria:Auth:Mode must be exactly ApiKey or Disabled, case-sensitive; numbers, lists, surrounding whitespace and empty values are refused.` With an unknown mode, no other mode-dependent auth rule SHALL be reported.

#### Scenario: Lower-case mode
- **WHEN** `Memoria:Auth:Mode` is `apikey`, `DatabasePath` is unset and `DefaultKeyLifetime` is 1 minute
- **THEN** the only auth mode failure reported is the mode message

### Requirement: Database path and default lifetime validation
In `ApiKey` mode, `Memoria:Auth:DatabasePath` SHALL be required. `Memoria:Auth:DefaultKeyLifetime`, when set, SHALL be between 1 hour and 730 days inclusive.

#### Scenario: Mode omitted without a database
- **WHEN** `Memoria:Auth:Mode` is not set and `Memoria:Auth:DatabasePath` is not set
- **THEN** startup fails with a message that `Memoria:Auth:DatabasePath` is required when the mode is `ApiKey`

#### Scenario: Lifetime too short
- **WHEN** `Memoria:Auth:DefaultKeyLifetime` is `00:59:59`
- **THEN** startup fails naming `Memoria:Auth:DefaultKeyLifetime`

### Requirement: Auth limit validation
The host SHALL refuse to start unless `Memoria:Auth:RateLimit:PermitLimit`, `RateLimit:Ingest:PermitLimit` and `FailedAuth:PermitLimit` are at least 1, `RateLimit:Window`, `RateLimit:Ingest:Window` and `FailedAuth:Window` are positive, `FailedAuth:MaxTrackedAddresses` is at least 2, and `Audit:MaxRowsPerKey` is at least 1.

#### Scenario: Bad rate limit
- **WHEN** `Memoria:Auth:RateLimit:PermitLimit` is 0
- **THEN** startup fails with `Memoria:Auth:RateLimit:PermitLimit must be at least 1.`

#### Scenario: Values on the limit
- **WHEN** `FailedAuth:MaxTrackedAddresses` is 2 and `Audit:MaxRowsPerKey` is 1
- **THEN** these rules do not stop the host

### Requirement: Trusted proxy validation
Every non-blank `Memoria:Auth:TrustedProxies` entry SHALL be an IP address or a CIDR range with a prefix length above 0, or the host SHALL refuse to start with a message naming the entry.

#### Scenario: Blank proxy entry
- **WHEN** `Memoria:Auth:TrustedProxies` holds one empty string, as a compose file sends when the variable is unset
- **THEN** the host starts and trusts no proxy

#### Scenario: Unparseable entry
- **WHEN** `Memoria:Auth:TrustedProxies` holds `proxy.local`
- **THEN** startup fails naming `proxy.local`

### Requirement: Digest key required with API keys
When `Memoria:Auth:Mode` is not `Disabled`, `Memoria:Ingest:DigestKey` SHALL be set and at least 32 characters long, or the host SHALL refuse to start.

#### Scenario: Short digest key
- **WHEN** the mode is `ApiKey` and `Memoria:Ingest:DigestKey` has 31 characters
- **THEN** startup fails naming `Memoria:Ingest:DigestKey`

#### Scenario: Disabled mode
- **WHEN** the mode is `Disabled` and `Memoria:Ingest:DigestKey` is unset
- **THEN** this rule does not stop the host

### Requirement: Sidecar and MCP validation
The host SHALL refuse to start unless `Memoria:Sidecar:BaseUrl` is an absolute http or https URL, `Memoria:Sidecar:Secret` is set whenever that URL's host is not loopback, `Timeout` and `ReadinessTimeout` are positive, and `ReadinessCacheTime` is between zero and one minute. When MCP is enabled, `Memoria:Mcp:Path` SHALL start with `/` and SHALL NOT start with `/v1` in any letter case.

#### Scenario: Remote sidecar without a secret
- **WHEN** `Memoria:Sidecar:BaseUrl` is `http://10.0.0.5:8282` and `Memoria:Sidecar:Secret` is unset
- **THEN** startup fails saying the secret is required when the sidecar is not on loopback

#### Scenario: Loopback sidecar without a secret
- **WHEN** `Memoria:Sidecar:BaseUrl` is `http://127.0.0.1:8282` and no secret is set
- **THEN** this rule does not stop the host

#### Scenario: MCP under /v1
- **WHEN** `Memoria:Mcp:Enabled` is true and `Memoria:Mcp:Path` is `/V1/mcp`
- **THEN** startup fails naming `Memoria:Mcp:Path`

### Requirement: Search validation
The host SHALL refuse to start unless `Memoria:Search:MaxLimit` is between 1 and 100, `DefaultLimit` is between 1 and `MaxLimit`, and `MaxMultiGetBytes` is between 1 and 268435456.

#### Scenario: Default above maximum
- **WHEN** `MaxLimit` is 20 and `DefaultLimit` is 21
- **THEN** startup fails naming `Memoria:Search:DefaultLimit`

### Requirement: Ingest limit validation
The host SHALL refuse to start unless `Memoria:Ingest:MaxDocumentBytes` is at least 65536, `MaxSessionBytes` is at least 1024, `MaxConcurrentLargeUploads`, `MaxConcurrentLargeDocuments`, `MaxConcurrentRenders` and `MinUploadBytesPerSecond` are at least 1, `SessionUploadDeadline`, `DocumentUploadDeadline` and `DeleteWriteWait` are positive, and `MinReindexInterval` is not negative.

#### Scenario: Tiny document limit
- **WHEN** `Memoria:Ingest:MaxDocumentBytes` is 65535
- **THEN** startup fails naming `Memoria:Ingest:MaxDocumentBytes`

### Requirement: Auth defaults
With only the committed `appsettings.json`, the auth settings SHALL be: `Mode` `ApiKey`; `AllowDisabledOnNetwork` false; rate limits on, 120 requests per minute plus an ingest budget of 1200 per minute; the failed-authentication budget on, 20 per minute over 10000 tracked addresses; audit with queries off, 90 days' retention and 100000 rows per key; no trusted proxies; and no default key lifetime.

#### Scenario: Unset rate limit
- **WHEN** no `Memoria:Auth:RateLimit` value is configured
- **THEN** each key may make 120 non-ingest requests per minute

### Requirement: Other defaults and required values
The other defaults SHALL be: `Sidecar:BaseUrl` `http://127.0.0.1:8282`, `Sidecar:Timeout` 2 minutes, `ReadinessTimeout` 5 seconds, `ReadinessCacheTime` 2 seconds, `Search:DefaultLimit` 10, `Search:MaxLimit` 100, `Mcp:Enabled` true and `Mcp:Path` `/mcp`. `Auth:DatabasePath` and `Ingest:DigestKey` SHALL have no default, so the committed settings alone SHALL NOT start a host.

#### Scenario: Committed settings alone
- **WHEN** the host starts with only `appsettings.json`
- **THEN** startup fails naming `Memoria:Auth:DatabasePath` and `Memoria:Ingest:DigestKey`

### Requirement: Default listen address
When neither `urls` (from `ASPNETCORE_URLS`, `--urls` or configuration) nor a `Kestrel:Endpoints` section is configured, the host SHALL listen on `http://0.0.0.0:8080`. A configured `urls` value or `Kestrel:Endpoints` section SHALL take precedence.

#### Scenario: Nothing configured
- **WHEN** no address is configured
- **THEN** the host listens on `http://0.0.0.0:8080`

#### Scenario: Kestrel endpoints
- **WHEN** a `Kestrel:Endpoints` section names an address and `urls` is unset
- **THEN** the host does not add `http://0.0.0.0:8080`

### Requirement: Container health-check switch
Running the API with `--health-check` as its first argument SHALL request `/health` on the running instance and exit without starting a host. It SHALL exit 0 on a success status, and exit 1 with a line on stderr on another status, a failed connection, or no answer within 4 seconds. The switch SHALL count only as the first argument.

#### Scenario: Instance down
- **WHEN** nothing listens at the probed address
- **THEN** the exit code is 1 and stderr says the URL is unreachable

#### Scenario: Switch not first
- **WHEN** the arguments are `--urls http://x --health-check`
- **THEN** the host starts normally instead of probing

### Requirement: Health-check address
The health check SHALL probe the first non-empty entry of the `ASPNETCORE_URLS` environment variable, or `http://0.0.0.0:8080` when it is unset. It SHALL replace the hosts `*`, `+`, `0.0.0.0` and `localhost` with `127.0.0.1`, and `::` with `::1`, and keep any other host.

#### Scenario: Wildcard address
- **WHEN** `ASPNETCORE_URLS` is `http://*:7070`
- **THEN** the probe requests `http://127.0.0.1:7070/health`

#### Scenario: Specific address
- **WHEN** `ASPNETCORE_URLS` is ` ; http://192.168.1.5:7073;http://192.168.1.5:7074`
- **THEN** the probe requests `http://192.168.1.5:7073/health`
