import hashlib
import secrets
from datetime import datetime, timedelta

from django.conf import settings
from django.contrib.auth.models import User
from django.db import transaction
from django.utils import timezone
from rest_framework.authentication import BaseAuthentication, get_authorization_header
from rest_framework.exceptions import AuthenticationFailed
from rest_framework.request import Request

from treeherder.perf.models import PerfCompareToken


def hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def issue_token(
    user: User,
    *,
    expires_at: datetime,
    sso_session_id: str | None = None,
    now: datetime | None = None,
) -> tuple[PerfCompareToken, str]:
    """
    Create a token for `user` and return it along with its raw value.

    `expires_at` is clamped to AUTH_MAX_SESSION_AGE_SECONDS from now, the same
    cap Treeherder puts on its own sessions. The frontend renews well within
    that window, so active users are unaffected; once renewals stop (e.g. the
    SSO account is deactivated) the token lapses promptly instead of lasting
    as long as the much longer-lived Auth0 tokens.
    """
    now = now or timezone.now()
    max_expires_at = now + timedelta(seconds=settings.AUTH_MAX_SESSION_AGE_SECONDS)
    raw_token = secrets.token_hex(32)
    token = PerfCompareToken.objects.create(
        user=user,
        token_hash=hash_token(raw_token),
        sso_session_id=sso_session_id,
        expires=min(expires_at, max_expires_at),
    )
    return token, raw_token


def replace_token(
    user: User,
    *,
    expires_at: datetime,
    sso_session_id: str | None,
    now: datetime | None = None,
) -> tuple[PerfCompareToken, str]:
    """
    Issue a new token for `user`, revoking earlier tokens from the same SSO session.

    `sso_session_id` is the Auth0 `sid` claim. Without it there is no way to
    tell which earlier tokens belong to this session, so none are revoked and
    they simply expire; revoking all of them would sign the user out on their
    other devices.
    """
    now = now or timezone.now()
    with transaction.atomic():
        if sso_session_id:
            PerfCompareToken.objects.filter(
                user=user, sso_session_id=sso_session_id, revoked_at__isnull=True
            ).update(revoked_at=now)

        return issue_token(
            user,
            expires_at=expires_at,
            sso_session_id=sso_session_id,
            now=now,
        )


def revoke_token(token: PerfCompareToken, *, now: datetime | None = None) -> None:
    if token.revoked_at is None:
        token.revoked_at = now or timezone.now()
        token.save(update_fields=["revoked_at"])


def token_is_valid(token: PerfCompareToken, *, now: datetime | None = None) -> bool:
    now = now or timezone.now()
    return token.revoked_at is None and token.expires > now


class PerfCompareTokenAuthentication(BaseAuthentication):
    def authenticate(self, request: Request) -> tuple[User, PerfCompareToken] | None:
        auth = get_authorization_header(request).split()

        if not auth:
            return None

        if auth[0].lower() != b"bearer":
            return None

        if len(auth) != 2:
            raise AuthenticationFailed("Authorization header must be of form 'Bearer {token}'")

        try:
            raw_token = auth[1].decode("utf-8")
        except UnicodeDecodeError:
            raise AuthenticationFailed("Invalid or expired token")

        token = (
            PerfCompareToken.objects.select_related("user")
            .filter(token_hash=hash_token(raw_token))
            .first()
        )

        if token is None or not token_is_valid(token) or not token.user.is_active:
            raise AuthenticationFailed("Invalid or expired token")

        return token.user, token

    def authenticate_header(self, request: Request) -> str:
        return 'Bearer realm="perfcompare"'
