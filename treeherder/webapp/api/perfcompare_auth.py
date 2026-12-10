import logging
from datetime import timedelta

import newrelic.agent
from django.conf import settings
from django.contrib.auth.models import User
from django.utils import timezone
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import AuthenticationFailed
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response

from treeherder.auth.backends import AuthBackend, AuthError, get_scm_level
from treeherder.auth.perfcompare import (
    PerfCompareTokenAuthentication,
    replace_token,
    revoke_token,
)
from treeherder.webapp.api.serializers import (
    PerfCompareMeSerializer,
    PerfCompareSsoSerializer,
)

logger = logging.getLogger(__name__)


def _serialize_user(user: User, include_permissions: bool = False) -> dict[str, int | str]:
    display_name = user.get_full_name() or user.email.split("@")[0] or user.username

    result = {
        "id": user.id,
        "email": user.email,
        "display_name": display_name,
    }

    if include_permissions:
        result["can_file_bugs"] = get_scm_level(user) >= 1 or user.is_staff

    return result


class PerfCompareAuthViewSet(viewsets.ViewSet):
    def get_authenticate_header(self, request: Request) -> str:
        # Makes DRF answer authentication failures with 401 (not 403) on every
        # action, including sso/, which has no authentication classes of its own.
        return 'Bearer realm="perfcompare"'

    @action(
        detail=False,
        methods=["post"],
        # The Authorization header here carries the Auth0 access token, not a
        # PerfCompare token, so PerfCompareTokenAuthentication must not run.
        authentication_classes=[],
        permission_classes=[AllowAny],
    )
    def sso(self, request: Request) -> Response:
        """
        Exchange Auth0 tokens (same headers as /api/auth/login/) for a PerfCompare token.

        The token expires with the SSO session -- whichever of the ID and access
        tokens expires first -- capped at AUTH_MAX_SESSION_AGE_SECONDS, so the
        frontend must keep renewing and re-exchanging.
        """
        try:
            user, user_info, seconds_until_expiry = AuthBackend().authenticate_sso_tokens(
                request,
                audiences=(settings.AUTH0_CLIENTID, settings.PERFCOMPARE_AUTH0_CLIENTID),
            )
        except AuthError as ex:
            # Same handling as /api/auth/login/: this may need attention from the
            # Treeherder or Taskcluster teams. The message never includes the tokens.
            newrelic.agent.notice_error()
            logger.error("PerfCompare SSO exchange failed: %s", ex)
            raise AuthenticationFailed(str(ex))

        if not user.is_active:
            raise AuthenticationFailed("This user has been disabled.")

        now = timezone.now()
        token, raw_token = replace_token(
            user,
            expires_at=now + timedelta(seconds=seconds_until_expiry),
            sso_session_id=user_info.get("sid"),
            now=now,
        )

        payload = {
            "token": raw_token,
            # The stored value, which issue_token may have shortened.
            "expires_at": token.expires,
            "user": _serialize_user(user),
        }
        return Response(
            PerfCompareSsoSerializer(payload).data,
            headers={"Cache-Control": "no-store"},
        )

    @action(
        detail=False,
        methods=["get"],
        authentication_classes=[PerfCompareTokenAuthentication],
        permission_classes=[IsAuthenticated],
    )
    def me(self, request: Request) -> Response:
        payload = {"user": _serialize_user(request.user, include_permissions=True)}
        return Response(PerfCompareMeSerializer(payload).data)

    @action(
        detail=False,
        methods=["post"],
        authentication_classes=[PerfCompareTokenAuthentication],
        permission_classes=[IsAuthenticated],
    )
    def logout(self, request: Request) -> Response:
        revoke_token(request.auth)
        return Response(status=status.HTTP_204_NO_CONTENT)
