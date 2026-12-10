"""
Tests for POST /api/perfcompare/auth/sso/.

Unlike tests/webapp/api/test_auth.py, these don't mock `_get_user_info`: ID tokens
are really signed with a test RSA key, and Treeherder's JWKS is swapped for that
key's public half. So signature, issuer, audience, expiry and at_hash checks all
run for real.

Logic shared with /api/auth/login/ (username rules, header parsing, untracked
groups) is covered in test_auth.py and not repeated here.
"""

import logging
import time
from datetime import timedelta

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from django.urls import reverse
from django.utils import timezone
from jose import jwk, jwt
from rest_framework import status

from treeherder.auth import backends
from treeherder.auth.backends import GROUPS_CLAIM
from treeherder.model.models import User
from treeherder.perf.models import PerfCompareToken

TEST_KID = "perfcompare-test-key"
PERFCOMPARE_CLIENT_ID = "perfcompare-test-client-id"
ACCESS_TOKEN = "auth0-access-token-value"
INCORRECT_CLAIMS = "Incorrect claims: please check the audience and issuer"

ONE_HOUR = 60 * 60
ONE_DAY = 24 * ONE_HOUR


def _generate_private_key_pem() -> bytes:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )


@pytest.fixture(scope="session")
def signing_key() -> bytes:
    return _generate_private_key_pem()


@pytest.fixture(scope="session")
def untrusted_signing_key() -> bytes:
    """A key Treeherder doesn't trust, for forging signatures under TEST_KID."""
    return _generate_private_key_pem()


@pytest.fixture(autouse=True)
def trusted_jwks(monkeypatch, signing_key, settings):
    public_jwk = jwk.construct(signing_key, "RS256").public_key().to_dict()
    public_jwk.update({"kid": TEST_KID, "use": "sig"})
    monkeypatch.setattr(backends, "jwks", {"keys": [public_jwk]})
    settings.PERFCOMPARE_AUTH0_CLIENTID = PERFCOMPARE_CLIENT_ID
    settings.AUTH_MAX_SESSION_AGE_SECONDS = 45 * 60


@pytest.fixture
def make_id_token(signing_key, untrusted_signing_key):
    def make(untrusted=False, expires_in=ONE_DAY, omit=(), **overrides):
        now = int(time.time())
        claims = {
            "iss": f"https://{backends.AUTH0_DOMAIN}/",
            "aud": PERFCOMPARE_CLIENT_ID,
            "sub": "ad|Mozilla-LDAP|jdoe",
            "email": "jdoe@mozilla.com",
            "iat": now,
            "exp": now + expires_in,
            "sid": "sso-session-1",
            GROUPS_CLAIM: ["all_scm_level_1"],
        }
        claims.update(overrides)
        for name in omit:
            claims.pop(name, None)
        return jwt.encode(
            claims,
            untrusted_signing_key if untrusted else signing_key,
            algorithm="RS256",
            headers={"kid": TEST_KID},
            access_token=ACCESS_TOKEN,
        )

    return make


def auth0_headers(id_token, access_token=ACCESS_TOKEN, access_expires_in=ONE_HOUR):
    return {
        "HTTP_AUTHORIZATION": f"Bearer {access_token}",
        "HTTP_ID_TOKEN": id_token,
        "HTTP_ACCESS_TOKEN_EXPIRES_AT": str(int(time.time()) + access_expires_in),
    }


def post_sso(client, id_token, **header_options):
    return client.post(reverse("perfcompare-auth-sso"), **auth0_headers(id_token, **header_options))


def get_me(client, raw_token):
    return client.get(reverse("perfcompare-auth-me"), HTTP_AUTHORIZATION=f"Bearer {raw_token}")


def _group_names(user) -> set[str]:
    return set(user.groups.values_list("name", flat=True))


# Successful exchanges


@pytest.mark.django_db
def test_sso_issues_working_token(client, make_id_token):
    response = post_sso(client, make_id_token())

    assert response.status_code == status.HTTP_200_OK
    assert response["Cache-Control"] == "no-store"
    body = response.json()
    user = User.objects.get(username="mozilla-ldap/jdoe@mozilla.com")
    assert body["user"] == {"id": user.id, "email": "jdoe@mozilla.com", "display_name": "jdoe"}

    me = get_me(client, body["token"])
    assert me.status_code == status.HTTP_200_OK
    assert me.json()["user"]["id"] == user.id


def test_sso_reuses_existing_treeherder_account(client, make_id_token, test_ldap_user):
    users_before = User.objects.count()

    response = post_sso(client, make_id_token(sub="ad|Mozilla-LDAP|user", email="user@foo.com"))

    assert response.status_code == status.HTTP_200_OK
    assert response.json()["user"]["id"] == test_ldap_user.id
    assert User.objects.count() == users_before


@pytest.mark.django_db
@pytest.mark.parametrize(
    "aud",
    [PERFCOMPARE_CLIENT_ID, backends.AUTH0_CLIENTID],
    ids=["perfcompare-client", "treeherder-client"],
)
def test_sso_accepts_both_audiences(client, make_id_token, aud):
    response = post_sso(client, make_id_token(aud=aud))

    assert response.status_code == status.HTTP_200_OK


# Rejected exchanges


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("token_options", "header_options", "detail"),
    [
        pytest.param(
            {"untrusted": True},
            {},
            "Invalid header: Unable to parse authentication",
            id="bad-signature",
        ),
        pytest.param({"aud": "some-other-client"}, {}, INCORRECT_CLAIMS, id="wrong-audience"),
        pytest.param({"iss": "https://evil.example.com/"}, {}, INCORRECT_CLAIMS, id="wrong-issuer"),
        pytest.param({"expires_in": -60}, {}, "Id token is expired", id="expired-id-token"),
        pytest.param(
            {},
            {"access_expires_in": -60},
            "Session expiry time has already passed!",
            id="expired-access-token",
        ),
        pytest.param(
            {},
            {"access_token": "a-different-access-token"},
            INCORRECT_CLAIMS,
            id="at-hash-mismatch",
        ),
        pytest.param(
            {"sub": "unknown-provider|jdoe"},
            {},
            "Unrecognized identity",
            id="unrecognized-identity",
        ),
    ],
)
def test_sso_rejects_invalid_tokens(client, make_id_token, token_options, header_options, detail):
    response = post_sso(client, make_id_token(**token_options), **header_options)

    assert response.status_code == status.HTTP_401_UNAUTHORIZED
    assert response["WWW-Authenticate"] == 'Bearer realm="perfcompare"'
    assert response.json()["detail"] == detail
    assert not PerfCompareToken.objects.exists()


@pytest.mark.django_db
def test_sso_ignores_unset_perfcompare_client_id(client, make_id_token, settings):
    settings.PERFCOMPARE_AUTH0_CLIENTID = ""

    response = post_sso(client, make_id_token(aud=""))

    assert response.status_code == status.HTTP_401_UNAUTHORIZED


def test_sso_rejects_inactive_user(client, make_id_token, test_ldap_user):
    test_ldap_user.is_active = False
    test_ldap_user.save(update_fields=["is_active"])

    response = post_sso(client, make_id_token(sub="ad|Mozilla-LDAP|user", email="user@foo.com"))

    assert response.status_code == status.HTTP_401_UNAUTHORIZED
    assert not PerfCompareToken.objects.filter(user=test_ldap_user).exists()


# Token expiry


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("id_expires_in", "access_expires_in", "expected_lifetime"),
    [
        pytest.param(10 * 60, 20 * 60, timedelta(minutes=10), id="id-token-sooner"),
        pytest.param(20 * 60, 10 * 60, timedelta(minutes=10), id="access-token-sooner"),
        pytest.param(7 * ONE_DAY, ONE_DAY, timedelta(minutes=45), id="capped"),
    ],
)
def test_sso_token_expiry(
    client, make_id_token, id_expires_in, access_expires_in, expected_lifetime
):
    response = post_sso(
        client, make_id_token(expires_in=id_expires_in), access_expires_in=access_expires_in
    )

    assert response.status_code == status.HTTP_200_OK
    token = PerfCompareToken.objects.get(user_id=response.json()["user"]["id"])
    assert abs((token.expires - timezone.now()) - expected_lifetime) < timedelta(seconds=10)
    assert response.json()["expires_at"] == token.expires.isoformat().replace("+00:00", "Z")


# Groups and is_staff


@pytest.mark.django_db
def test_sso_updates_groups_on_re_exchange(client, make_id_token):
    first = post_sso(client, make_id_token(**{GROUPS_CLAIM: ["all_scm_level_1", "sheriff"]}))
    user = User.objects.get(pk=first.json()["user"]["id"])
    assert _group_names(user) == {"all_scm_level_1", "sheriff"}
    assert user.is_staff
    assert get_me(client, first.json()["token"]).json()["user"]["can_file_bugs"] is True

    second = post_sso(client, make_id_token(sid="sso-session-2", **{GROUPS_CLAIM: []}))
    user.refresh_from_db()
    assert _group_names(user) == set()
    assert not user.is_staff
    assert get_me(client, second.json()["token"]).json()["user"]["can_file_bugs"] is False


@pytest.mark.django_db
def test_sso_absent_groups_claim_keeps_existing_groups(client, make_id_token):
    post_sso(client, make_id_token(**{GROUPS_CLAIM: ["all_scm_level_1", "sheriff"]}))

    response = post_sso(client, make_id_token(omit=[GROUPS_CLAIM]))

    user = User.objects.get(pk=response.json()["user"]["id"])
    assert _group_names(user) == {"all_scm_level_1", "sheriff"}
    assert user.is_staff


# Re-exchange and the SSO session id


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("first_sid", "second_sid", "first_token_still_valid"),
    [
        pytest.param("sso-session-1", "sso-session-1", False, id="same-session-revokes"),
        pytest.param("sso-session-1", "sso-session-2", True, id="other-session-keeps"),
        pytest.param(None, None, True, id="no-session-id-keeps"),
    ],
)
def test_re_exchange_revocation(
    client, make_id_token, first_sid, second_sid, first_token_still_valid
):
    def exchange(sid):
        id_token = make_id_token(omit=["sid"]) if sid is None else make_id_token(sid=sid)
        return post_sso(client, id_token).json()["token"]

    first = exchange(first_sid)
    second = exchange(second_sid)

    expected = status.HTTP_200_OK if first_token_still_valid else status.HTTP_401_UNAUTHORIZED
    assert get_me(client, first).status_code == expected
    assert get_me(client, second).status_code == status.HTTP_200_OK


# Auth0 tokens are never logged


@pytest.mark.django_db
@pytest.mark.parametrize("untrusted", [False, True], ids=["success", "failure"])
def test_auth0_tokens_are_not_logged(client, make_id_token, caplog, untrusted):
    caplog.set_level(logging.DEBUG)
    id_token = make_id_token(untrusted=untrusted)

    post_sso(client, id_token)

    assert id_token not in caplog.text
    assert ACCESS_TOKEN not in caplog.text


# Cross-origin access from PerfCompare


def test_sso_preflight_allows_auth_headers(client):
    response = client.options(
        reverse("perfcompare-auth-sso"),
        HTTP_ORIGIN="https://perf.compare.firefox.com",
        HTTP_ACCESS_CONTROL_REQUEST_METHOD="POST",
        HTTP_ACCESS_CONTROL_REQUEST_HEADERS="authorization,id-token,access-token-expires-at",
    )

    allowed = {h.strip() for h in response["Access-Control-Allow-Headers"].split(",")}
    assert {"authorization", "id-token", "access-token-expires-at"} <= allowed


# Treeherder's own login is unchanged


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("aud", "expected_status"),
    [
        pytest.param(backends.AUTH0_CLIENTID, status.HTTP_200_OK, id="treeherder-client"),
        pytest.param(PERFCOMPARE_CLIENT_ID, status.HTTP_403_FORBIDDEN, id="perfcompare-client"),
    ],
)
def test_treeherder_login_audience(client, make_id_token, aud, expected_status):
    response = client.get(reverse("auth-login"), **auth0_headers(make_id_token(aud=aud)))

    assert response.status_code == expected_status
    assert not PerfCompareToken.objects.exists()
