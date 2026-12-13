from django.contrib.auth.models import User
from rest_framework import status, viewsets
from rest_framework.decorators import action
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response

from treeherder.auth.backends import get_scm_level
from treeherder.auth.perfcompare import PerfCompareTokenAuthentication, revoke_token
from treeherder.webapp.api.serializers import PerfCompareMeSerializer


def _serialize_user(user: User) -> dict[str, int | str | bool]:
    display_name = user.get_full_name() or user.email.split("@")[0] or user.username

    return {
        "id": user.id,
        "email": user.email,
        "display_name": display_name,
        "can_file_bugs": get_scm_level(user) >= 1 or user.is_staff,
    }


class PerfCompareAuthViewSet(viewsets.ViewSet):
    @action(
        detail=False,
        methods=["get"],
        authentication_classes=[PerfCompareTokenAuthentication],
        permission_classes=[IsAuthenticated],
    )
    def me(self, request: Request) -> Response:
        payload = {"user": _serialize_user(request.user)}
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
