import logging
from datetime import timedelta

import pytest
from django.contrib.auth import SESSION_KEY
from django.contrib.auth.models import Group
from django.urls import reverse
from django.utils import timezone
from rest_framework import status

from treeherder.auth.perfcompare import (
    hash_token,
    issue_token,
    replace_token,
    revoke_token,
)
from treeherder.perf.models import PerfCompareToken


def bearer(raw_token):
    return f"Bearer {raw_token}"


def token_expiry():
    """An expiry inside the AUTH_MAX_SESSION_AGE_SECONDS cap, so it is stored unchanged."""
    return timezone.now() + timedelta(minutes=30)


@pytest.mark.django_db
def test_issue_token_stores_only_hash(test_perfcompare_user):
    expires_at = token_expiry()

    token, raw_token = issue_token(
        test_perfcompare_user,
        expires_at=expires_at,
        sso_session_id="session-1",
    )

    assert token.token_hash == hash_token(raw_token)
    assert token.token_hash != raw_token
    assert token.sso_session_id == "session-1"
    assert token.expires == expires_at
    assert not PerfCompareToken.objects.filter(token_hash=raw_token).exists()


@pytest.mark.django_db
def test_issue_token_caps_expiry_at_max_session_age(test_perfcompare_user, settings):
    settings.AUTH_MAX_SESSION_AGE_SECONDS = 45 * 60
    now = timezone.now()

    token, _ = issue_token(
        test_perfcompare_user,
        expires_at=now + timedelta(days=7),
        now=now,
    )

    assert token.expires == now + timedelta(minutes=45)


@pytest.mark.django_db
def test_issue_token_keeps_expiry_shorter_than_cap(test_perfcompare_user, settings):
    settings.AUTH_MAX_SESSION_AGE_SECONDS = 45 * 60
    now = timezone.now()
    expires_at = now + timedelta(minutes=10)

    token, _ = issue_token(
        test_perfcompare_user,
        expires_at=expires_at,
        now=now,
    )

    assert token.expires == expires_at


@pytest.mark.django_db
def test_replace_token_caps_expiry_at_max_session_age(test_perfcompare_user, settings):
    settings.AUTH_MAX_SESSION_AGE_SECONDS = 45 * 60
    now = timezone.now()

    token, _ = replace_token(
        test_perfcompare_user,
        expires_at=now + timedelta(days=7),
        sso_session_id="session-1",
        now=now,
    )

    assert token.expires == now + timedelta(minutes=45)


@pytest.mark.django_db
def test_replace_token_revokes_same_session_only(test_perfcompare_user):
    first_token, _ = issue_token(
        test_perfcompare_user,
        expires_at=token_expiry(),
        sso_session_id="session-1",
    )
    other_token, other_raw_token = issue_token(
        test_perfcompare_user,
        expires_at=token_expiry(),
        sso_session_id="session-2",
    )

    replacement, _ = replace_token(
        test_perfcompare_user,
        expires_at=token_expiry(),
        sso_session_id="session-1",
    )

    first_token.refresh_from_db()
    other_token.refresh_from_db()
    assert first_token.revoked_at is not None
    assert other_token.revoked_at is None
    assert replacement.revoked_at is None
    assert PerfCompareToken.objects.filter(pk=other_token.pk).exists()
    assert other_raw_token


@pytest.mark.django_db
def test_replace_token_without_session_revokes_nothing(test_perfcompare_user):
    first_token, _ = issue_token(
        test_perfcompare_user,
        expires_at=token_expiry(),
        sso_session_id="session-1",
    )
    second_token, _ = issue_token(
        test_perfcompare_user,
        expires_at=token_expiry(),
        sso_session_id="session-2",
    )

    replacement, _ = replace_token(
        test_perfcompare_user,
        expires_at=token_expiry(),
        sso_session_id=None,
    )

    first_token.refresh_from_db()
    second_token.refresh_from_db()
    assert first_token.revoked_at is None
    assert second_token.revoked_at is None
    assert replacement.revoked_at is None


def test_me_returns_current_user(client, perfcompare_token):
    token, raw_token = perfcompare_token

    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )

    assert response.status_code == status.HTTP_200_OK
    assert response.json() == {
        "user": {
            "id": token.user.id,
            "email": "jdoe@example.com",
            "display_name": "jdoe",
            "can_file_bugs": False,
        }
    }


def test_me_includes_can_file_bugs_for_committer(client, perfcompare_token):
    token, raw_token = perfcompare_token
    token.user.groups.add(Group.objects.get_or_create(name="all_scm_level_1")[0])

    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )

    assert response.status_code == status.HTTP_200_OK
    assert response.json()["user"]["can_file_bugs"] is True


def test_me_without_token_returns_401(client):
    response = client.get(reverse("perfcompare-auth-me"))

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


@pytest.mark.parametrize(
    "authorization",
    [
        "Basic abc",
        "Bearer",
        "Bearer one two",
        "Bearer ",
    ],
)
def test_me_with_malformed_authorization_returns_401(client, authorization):
    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=authorization,
    )

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


@pytest.mark.django_db
def test_me_with_unknown_token_returns_401(client):
    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer("not-a-real-token"),
    )

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_me_with_expired_token_returns_401(client, perfcompare_token):
    token, raw_token = perfcompare_token
    token.expires = timezone.now() - timedelta(seconds=1)
    token.save(update_fields=["expires"])

    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_me_with_revoked_token_returns_401(client, perfcompare_token):
    token, raw_token = perfcompare_token
    revoke_token(token)

    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_me_with_inactive_user_returns_401(client, perfcompare_token):
    token, raw_token = perfcompare_token
    token.user.is_active = False
    token.user.save(update_fields=["is_active"])

    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_session_auth_does_not_satisfy_perfcompare_endpoints(client, test_perfcompare_user):
    session = client.session
    session[SESSION_KEY] = str(test_perfcompare_user.pk)
    session.save()

    response = client.get(reverse("perfcompare-auth-me"))

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_logout_revokes_current_token(client, perfcompare_token):
    token, raw_token = perfcompare_token

    response = client.post(
        reverse("perfcompare-auth-logout"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )

    assert response.status_code == status.HTTP_204_NO_CONTENT
    token.refresh_from_db()
    assert token.revoked_at is not None

    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_logout_without_token_returns_401(client):
    response = client.post(reverse("perfcompare-auth-logout"))

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_logout_does_not_revoke_other_tokens(client, perfcompare_token):
    token, raw_token = perfcompare_token
    _, other_raw_token = issue_token(
        token.user,
        expires_at=token_expiry(),
        sso_session_id="other-session",
    )

    response = client.post(
        reverse("perfcompare-auth-logout"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )
    assert response.status_code == status.HTTP_204_NO_CONTENT

    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer(other_raw_token),
    )

    assert response.status_code == status.HTTP_200_OK


def test_deleting_user_cascades_to_tokens(perfcompare_token):
    token, _ = perfcompare_token
    token_id = token.pk

    token.user.delete()

    assert not PerfCompareToken.objects.filter(pk=token_id).exists()


@pytest.mark.django_db
def test_invalid_token_is_not_logged(client, caplog):
    raw_token = "super-secret-token-value"
    caplog.set_level(logging.DEBUG)

    response = client.get(
        reverse("perfcompare-auth-me"),
        HTTP_AUTHORIZATION=bearer(raw_token),
    )

    assert response.status_code == status.HTTP_401_UNAUTHORIZED
    assert raw_token not in caplog.text
