"""Transverse middleware: CORS, rate limiting, security headers, request IDs.

These are intentionally simple and dependency-light (no Redis, no external
observability stack) so they stay safe to run in both local dev and the
Docker Compose deployment.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import logging
import time
import uuid
from collections import OrderedDict, defaultdict
from typing import Any

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from studio_contracts.version import (
    CLIENT_FAMILIES,
    CLIENT_HEADER,
    CLIENT_STATUS_RECOMMENDED,
    LATEST_HEADER,
    UPDATE_HEADER,
    VERSION_HEADER,
)

from studio_api.compat import check_client, client_status, family_latest, family_minimum
from studio_api.observability import MetricsMiddleware
from studio_api.security_log import security_event
from studio_api.services import http_metrics
from studio_api.settings import Settings

logger = logging.getLogger(__name__)


class HttpMetricsMiddleware(BaseHTTPMiddleware):
    """Feed the hourly operator counters (fiche C1/C3): request count, 5xx and
    latency. Probes, docs and `/metrics` are not client API calls and are
    skipped. Only numbers are kept — never a path, a query string or a body.
    Streaming responses are timed to their headers, which is what a caller
    waits for before the first byte.
    """

    _SKIP_PATHS = frozenset(
        {
            "/healthz",
            "/readyz",
            "/metrics",
            "/version",
            "/openapi.json",
            "/docs",
            "/docs/oauth2-redirect",
            "/redoc",
        }
    )

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        if request.url.path in self._SKIP_PATHS:
            return await call_next(request)
        started = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception:
            http_metrics.METRICS.record(500, (time.perf_counter() - started) * 1000)
            raise
        http_metrics.METRICS.record(response.status_code, (time.perf_counter() - started) * 1000)
        return response


class ClientVersionGuardMiddleware(BaseHTTPMiddleware):
    """C1 compatibility gate: a client declaring a build below the family
    minimum gets 426 `client_upgrade_required` with an update invitation.

    A client inside the grace window — at least the minimum, below the newest
    release — is served normally and flagged with an additive advisory header
    (`X-Studio-Client-Update: recommended`), never blocked. Pass-through by
    design for everything else — missing headers (pre-C1 clients), unknown
    families and unparsable versions never block, so an N-1 client keeps
    working untouched. Skips the unauthenticated probes and the signed GitHub
    webhook.
    """

    _SKIP_PATHS = {"/healthz", "/metrics", "/version", "/api/v1/github/webhook"}

    def __init__(self, app: Any, settings: Settings) -> None:
        super().__init__(app)
        self._settings = settings

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        if request.url.path in self._SKIP_PATHS or not request.url.path.startswith("/api/v1"):
            return await call_next(request)
        client = (request.headers.get(CLIENT_HEADER) or "").lower()
        if client not in CLIENT_FAMILIES:
            return await call_next(request)
        client_version = request.headers.get(VERSION_HEADER)
        if check_client(client, client_version, self._settings):
            response = await call_next(request)
            if client_status(client, client_version, self._settings) == CLIENT_STATUS_RECOMMENDED:
                response.headers[UPDATE_HEADER] = CLIENT_STATUS_RECOMMENDED
                response.headers[LATEST_HEADER] = str(family_latest(self._settings, client))
            return response
        minimum = str(family_minimum(self._settings, client))
        latest = str(family_latest(self._settings, client))
        return Response(
            content=json.dumps(
                {
                    "detail": {
                        "error_code": "client_upgrade_required",
                        "client": client,
                        "client_version": client_version,
                        "minimum_supported": minimum,
                        "latest": latest,
                        "message": (
                            "This client version is no longer supported. "
                            "Please update to the latest release."
                        ),
                    }
                }
            ),
            status_code=426,
            media_type="application/json",
        )


class RequestIdMiddleware(BaseHTTPMiddleware):
    """Attach a stable request id to every request/response."""

    def __init__(self, app: Any, header_name: str = "x-request-id") -> None:
        super().__init__(app)
        self.header_name = header_name

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        request_id = request.headers.get(self.header_name)
        if not request_id:
            request_id = uuid.uuid4().hex
        request.state.request_id = request_id
        response = await call_next(request)
        response.headers[self.header_name] = request_id
        return response


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Baseline security headers. Not a substitute for CORS/auth."""

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        response = await call_next(request)
        response.headers["x-content-type-options"] = "nosniff"
        response.headers["x-frame-options"] = "DENY"
        response.headers["referrer-policy"] = "strict-origin-when-cross-origin"
        response.headers["permissions-policy"] = (
            "accelerometer=(), camera=(), geolocation=(), gyroscope=(), "
            "magnetometer=(), microphone=(), payment=(), usb=()"
        )
        return response


IPNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network

# Set by the auth dependency (`deps.get_current_machine`) once the bearer token
# has actually been verified; the rate limiter only trusts a token as a bucket
# key after seeing this flag (scope["state"] is shared with the middleware).
AUTHENTICATED_STATE_FLAG = "bearer_authenticated"
# Resolved client IP (trusted-proxy aware), published for endpoint-level
# guards so they never re-implement the X-Forwarded-For trust chain.
CLIENT_IP_STATE = "client_ip"


def parse_trusted_proxies(spec: str) -> tuple[IPNetwork, ...]:
    """Comma-separated IPs/CIDRs. An invalid entry fails at startup."""
    return tuple(
        ipaddress.ip_network(part.strip(), strict=False) for part in spec.split(",") if part.strip()
    )


class RateLimitMiddleware(BaseHTTPMiddleware):
    """In-memory token-bucket rate limiter.

    Key precedence:
    1. Hash of a bearer token this process has already seen authenticate
       successfully (so two callers behind NAT are distinct). An unverified
       token never gets its own bucket: rotating fake tokens stays keyed on IP.
    2. Client IP. `X-Forwarded-For` is honored only when the direct peer is a
       trusted proxy (`STUDIO_TRUSTED_PROXIES`), and then the rightmost hop not
       itself a trusted proxy is used — a spoofed left part is ignored.

    `/api/v1/auth/*` has its own stricter bucket, always keyed on client IP,
    except the authenticated identity read `/api/v1/auth/me`.

    This is per-process state; a real production deployment with multiple API
    replicas should switch to a shared store. The middleware stays intentionally
    simple so it does not become a dependency or scaling blocker for the V1
    single-node compose stack.
    """

    AUTH_PATH_PREFIX = "/api/v1/auth/"
    AUTHENTICATED_AUTH_PATHS = frozenset({"/api/v1/auth/me"})
    MAX_AUTHENTICATED_TOKENS = 10_000
    # 429 security events: at most one per (bucket, key) per window, so a
    # flooding client cannot flood the security log; the next event reports
    # how many 429s were suppressed in between.
    EVENT_WINDOW_SECONDS = 60.0
    MAX_EVENT_KEYS = 10_000

    def __init__(
        self,
        app: Any,
        requests_per_minute: int = 120,
        burst: int = 20,
        webhook_requests_per_minute: int = 600,
        webhook_burst: int = 60,
        auth_requests_per_minute: int = 10,
        auth_burst: int = 5,
        trusted_proxies: tuple[IPNetwork, ...] = (),
    ) -> None:
        super().__init__(app)
        self.requests_per_minute = max(requests_per_minute, 1)
        self.burst = max(burst, 1)
        self.webhook_requests_per_minute = max(webhook_requests_per_minute, 1)
        self.webhook_burst = max(webhook_burst, 1)
        self.auth_requests_per_minute = max(auth_requests_per_minute, 1)
        self.auth_burst = max(auth_burst, 1)
        self.trusted_proxies = trusted_proxies
        self._tokens: dict[str, float] = defaultdict(float)
        self._last_update: dict[str, float] = defaultdict(float)
        self._webhook_tokens: dict[str, float] = defaultdict(float)
        self._webhook_last_update: dict[str, float] = defaultdict(float)
        self._auth_tokens: dict[str, float] = defaultdict(float)
        self._auth_last_update: dict[str, float] = defaultdict(float)
        # Bounded LRU of token hashes verified by the auth dependency.
        self._authenticated: OrderedDict[str, None] = OrderedDict()
        # (bucket, key) -> [last event time, suppressed count since].
        self._limit_events: OrderedDict[tuple[str, str], list[float]] = OrderedDict()
        self._lock: Any = None

    async def _get_lock(self) -> Any:
        if self._lock is None:
            import asyncio

            self._lock = asyncio.Lock()
        return self._lock

    def _is_trusted_proxy(self, host: str) -> bool:
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            return False
        return any(address in network for network in self.trusted_proxies)

    def client_ip(self, request: Request) -> str:
        peer = request.client.host if request.client else "unknown"
        if not self._is_trusted_proxy(peer):
            return peer
        hops = [
            hop.strip()
            for header in request.headers.getlist("x-forwarded-for")
            for hop in header.split(",")
            if hop.strip()
        ]
        for hop in reversed(hops):
            if not self._is_trusted_proxy(hop):
                return hop
        return hops[0] if hops else peer

    @staticmethod
    def _bearer_hash(request: Request) -> str | None:
        auth = request.headers.get("authorization", "")
        if not auth.startswith("Bearer "):
            return None
        token = auth[7:].strip()
        return hashlib.sha256(token.encode()).hexdigest()[:32] if token else None

    def _key(self, request: Request, token_hash: str | None) -> str:
        if token_hash is not None and token_hash in self._authenticated:
            self._authenticated.move_to_end(token_hash)
            return f"token:{token_hash}"
        return f"ip:{self.client_ip(request)}"

    def _record_auth_outcome(
        self, request: Request, token_hash: str | None, response: Response
    ) -> None:
        if token_hash is None:
            return
        if getattr(request.state, AUTHENTICATED_STATE_FLAG, False):
            self._authenticated[token_hash] = None
            self._authenticated.move_to_end(token_hash)
            while len(self._authenticated) > self.MAX_AUTHENTICATED_TOKENS:
                self._authenticated.popitem(last=False)
        elif response.status_code == 401:
            # Revoked since it was cached: back to the IP bucket.
            self._authenticated.pop(token_hash, None)

    def _log_rate_limited(self, request: Request, bucket: str, key: str, now: float) -> None:
        """Emit a `rate_limit.exceeded` security event, once per key and window.

        Only the bucket name, resolved client IP and path are logged: the key
        may embed a token hash and the query string may carry secrets.
        """
        event_key = (bucket, key)
        entry = self._limit_events.get(event_key)
        if entry is not None and now - entry[0] < self.EVENT_WINDOW_SECONDS:
            entry[1] += 1
            return
        suppressed = int(entry[1]) if entry is not None else 0
        self._limit_events[event_key] = [now, 0.0]
        self._limit_events.move_to_end(event_key)
        while len(self._limit_events) > self.MAX_EVENT_KEYS:
            self._limit_events.popitem(last=False)
        security_event(
            "rate_limit.exceeded",
            outcome="blocked",
            level=logging.WARNING,
            bucket=bucket,
            client_ip=self.client_ip(request),
            path=request.url.path,
            suppressed=suppressed or None,
        )

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        path = request.url.path
        # Preflights carry no bearer: counting them would drain the IP bucket
        # shared by every client behind it before the real request is made.
        if request.method == "OPTIONS" or path in {"/healthz", "/metrics", "/version"}:
            return await call_next(request)

        # One trusted-proxy resolution per request, reused by endpoint guards.
        setattr(request.state, CLIENT_IP_STATE, self.client_ip(request))

        # The GitHub webhook has its own bucket (DEC-0059): it carries no
        # machine token, so the default per-token key would collapse every
        # GitHub retry onto one IP bucket and throttle legitimate
        # redeliveries. Keyed per repository event stream instead.
        if path == "/api/v1/github/webhook":
            return await self._dispatch_with_bucket(
                call_next,
                request,
                "webhook",
                "github-webhook" + self._key(request, None),
                self._webhook_tokens,
                self._webhook_last_update,
                self.webhook_requests_per_minute,
                self.webhook_burst,
            )
        # Login and other auth endpoints: always per client IP, whatever the
        # bearer, with a stricter budget against credential stuffing.
        if path.startswith(self.AUTH_PATH_PREFIX) and path not in self.AUTHENTICATED_AUTH_PATHS:
            return await self._dispatch_with_bucket(
                call_next,
                request,
                "auth",
                "auth" + self._key(request, None),
                self._auth_tokens,
                self._auth_last_update,
                self.auth_requests_per_minute,
                self.auth_burst,
            )
        token_hash = self._bearer_hash(request)
        response = await self._dispatch_with_bucket(
            call_next,
            request,
            "general",
            self._key(request, token_hash),
            self._tokens,
            self._last_update,
            self.requests_per_minute,
            self.burst,
        )
        self._record_auth_outcome(request, token_hash, response)
        return response

    async def _dispatch_with_bucket(
        self,
        call_next: RequestResponseEndpoint,
        request: Request,
        bucket: str,
        key: str,
        tokens: dict[str, float],
        last_update: dict[str, float],
        requests_per_minute: int,
        burst: int,
    ) -> Response:
        now = time.monotonic()
        rate_per_second = requests_per_minute / 60.0
        async with await self._get_lock():
            last = last_update.get(key, now)
            current = min(
                burst,
                tokens.get(key, burst) + rate_per_second * (now - last),
            )
            if current < 1.0:
                self._log_rate_limited(request, bucket, key, now)
                return Response(
                    content='{"detail":"rate limit exceeded"}',
                    status_code=429,
                    media_type="application/json",
                    headers={"retry-after": str(int(60 / requests_per_minute) + 1)},
                )
            tokens[key] = current - 1.0
            last_update[key] = now

        return await call_next(request)


def setup_middleware(app: FastAPI, settings: Settings) -> None:
    """Register all transverse middleware in the correct order."""
    app.add_middleware(SecurityHeadersMiddleware)
    app.add_middleware(RequestIdMiddleware, header_name=settings.request_id_header)
    app.add_middleware(ClientVersionGuardMiddleware, settings=settings)
    if settings.http_measure_enabled:
        app.add_middleware(HttpMetricsMiddleware)
    app.add_middleware(
        RateLimitMiddleware,
        requests_per_minute=settings.rate_limit_requests_per_minute,
        burst=settings.rate_limit_burst,
        webhook_requests_per_minute=settings.github_webhook_rate_limit_per_minute,
        webhook_burst=settings.github_webhook_rate_limit_burst,
        auth_requests_per_minute=settings.auth_rate_limit_requests_per_minute,
        auth_burst=settings.auth_rate_limit_burst,
        trusted_proxies=parse_trusted_proxies(settings.trusted_proxies),
    )
    app.add_middleware(MetricsMiddleware)
    # CORS last = outermost: every response, including a 429 from the rate
    # limiter, carries the CORS headers (otherwise the browser reports a
    # network error), and preflights are answered before any quota is spent.
    # Trade-off: preflights skip RequestId/SecurityHeaders/metrics.
    origins = [o.strip() for o in settings.cors_origins.split(",") if o.strip()]
    if origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=origins,
            allow_credentials=True,
            allow_methods=["*"],
            allow_headers=["*"],
            # Chromium caps preflight caching at 2 h; Starlette defaults to 10 min.
            max_age=7200,
            expose_headers=[
                settings.request_id_header,
                UPDATE_HEADER,
                LATEST_HEADER,
                "X-Total-Count",
                # Cross-origin clients (Desktop) need it to replay a 429.
                "Retry-After",
            ],
        )
