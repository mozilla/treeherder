import pytest
import responses
from django.conf import settings

from treeherder.intermittents_commenter.commenter import Commenter


@responses.activate
def test_intermittents_commenter(
    bug_data,
    mock_test_variants_firefoxci_request,
    mock_test_manifests_firefoxci_request,
    mock_testrun_matrix_firefoxci_request,
    mock_summary_groups_request,
):
    startday = "2022-05-09"
    endday = "2025-05-10"
    alt_startday = startday
    alt_endday = endday

    process = Commenter(weekly_mode=True, dry_run=True)
    params = {"include_fields": "product%2C+component%2C+priority%2C+whiteboard%2C+id"}
    url = "{}/rest/bug?id={}&include_fields={}".format(
        settings.BZ_API_URL, bug_data["bug_id"], params["include_fields"]
    )

    content = {
        "bugs": [
            {
                "component": "General",
                "priority": "P3",
                "product": "Testing",
                "whiteboard": "[stockwell infra] [see summary at comment 92]",
                "id": bug_data["bug_id"],
            }
        ],
        "faults": [],
    }

    responses.add(responses.Response(method="GET", url=url, json=content, status=200))

    resp = process.fetch_bug_details(bug_data["bug_id"])
    assert resp == content["bugs"]

    comment_params = process.generate_bug_changes(startday, endday, alt_startday, alt_endday)

    with open("tests/intermittents_commenter/expected_comment.text") as comment:
        expected_comment = comment.read()
    assert comment_params[0]["changes"]["comment"]["body"] == expected_comment


@responses.activate
def test_intermittents_commenter_with_failures(
    bug_data_with_5_failures,
    mock_test_variants_firefoxci_request,
    mock_test_manifests_firefoxci_request,
    mock_testrun_matrix_firefoxci_request,
    mock_summary_groups_request,
):
    startday = "2022-05-09"
    endday = "2025-05-10"
    alt_startday = startday
    alt_endday = endday

    process = Commenter(weekly_mode=True, dry_run=True)
    params = {"include_fields": "product%2C+component%2C+priority%2C+whiteboard%2C+id"}
    url = "{}/rest/bug?id={}&include_fields={}".format(
        settings.BZ_API_URL, bug_data_with_5_failures["bug_id"], params["include_fields"]
    )

    content = {
        "bugs": [
            {
                "component": "General",
                "priority": "P3",
                "product": "Testing",
                "whiteboard": "[stockwell infra] [see summary at comment 92]",
                "id": bug_data_with_5_failures["bug_id"],
            }
        ],
        "faults": [],
    }

    responses.add(responses.Response(method="GET", url=url, json=content, status=200))

    resp = process.fetch_bug_details(bug_data_with_5_failures["bug_id"])
    assert resp == content["bugs"]

    comment_params = process.generate_bug_changes(startday, endday, alt_startday, alt_endday)

    with open("tests/intermittents_commenter/expected_comment_with_5_failures.text") as comment:
        expected_comment = comment.read()
    assert comment_params[0]["changes"]["comment"]["body"] == expected_comment


@responses.activate
def test_intermittents_commenter_with_no_runcount(
    bug_data_with_5_failures,
    mock_test_variants_firefoxci_request,
    mock_test_manifests_firefoxci_request,
    mock_testrun_matrix_firefoxci_request,
    mock_summary_groups_request,
):
    startday = "2025-01-01"
    endday = "2025-05-10"
    alt_startday = startday
    alt_endday = endday

    process = Commenter(weekly_mode=True, dry_run=True)
    params = {"include_fields": "product%2C+component%2C+priority%2C+whiteboard%2C+id"}
    url = "{}/rest/bug?id={}&include_fields={}".format(
        settings.BZ_API_URL, bug_data_with_5_failures["bug_id"], params["include_fields"]
    )

    content = {
        "bugs": [
            {
                "component": "General",
                "priority": "P3",
                "product": "Testing",
                "whiteboard": "[stockwell infra] [see summary at comment 92]",
                "id": bug_data_with_5_failures["bug_id"],
            }
        ],
        "faults": [],
    }

    responses.add(responses.Response(method="GET", url=url, json=content, status=200))

    resp = process.fetch_bug_details(bug_data_with_5_failures["bug_id"])
    assert resp == content["bugs"]

    comment_params = process.generate_bug_changes(startday, endday, alt_startday, alt_endday)

    with open("tests/intermittents_commenter/expected_comment_no_runcount.text") as comment:
        expected_comment = comment.read()
    assert comment_params[0]["changes"]["comment"]["body"] == expected_comment


def test_get_test_variants(mock_test_variants_firefoxci_request):
    process = Commenter(weekly_mode=True, dry_run=True)
    test_suite = "mochitest-browser-chrome-spi-nw-10"
    variants = process.get_test_variant(test_suite)
    assert variants == "spi-nw"
    test_suite = "mochitest-browser-chrome-2"
    variants = process.get_test_variant(test_suite)
    assert variants == "no_variant"


@pytest.mark.parametrize(
    "job_type_name, machine_platform, expected_platform, expected_os, expected_arch, expected_build_type",
    [
        ("build-win32/opt", "windows2012-32", "windows2012", "windows", "x86", "opt"),
        ("build-win64/debug", "windows2012-64", "windows2012", "windows", "x86_64", "debug"),
        (
            "build-win64-aarch64/opt",
            "windows2012-aarch64",
            "windows2012",
            "windows",
            "aarch64",
            "opt",
        ),
        (
            "test-windows11-64-24h2/opt-mochitest-plain-1",
            "windows11-64-24h2",
            "windows11",
            "windows",
            "x86_64",
            "opt",
        ),
        (
            "test-linux1804-64/debug-mochitest-browser-chrome-2",
            "linux1804-64",
            "linux1804",
            "linux",
            "x86_64",
            "debug",
        ),
        (
            "test-macosx1500-aarch64/opt-xpcshell-1",
            "macosx1500-aarch64",
            "macosx1500",
            "mac",
            "aarch64",
            "opt",
        ),
        (
            "build-macosx64-aarch64/debug",
            "osx-cross-aarch64",
            "macosx64",
            "mac",
            "aarch64",
            "debug",
        ),
        ("Gecko Decision Task", "gecko-decision", "gecko-decision", "", "", "unknown build"),
        ("source-test-mozlint-eslint", "lint", "lint", "", "", "unknown build"),
        ("Gecko Decision Task", "", "unknown", "", "", "unknown build"),
    ],
)
def test_get_bug_run_info(
    job_type_name,
    machine_platform,
    expected_platform,
    expected_os,
    expected_arch,
    expected_build_type,
):
    process = Commenter(weekly_mode=True, dry_run=True)
    process.test_variants = {}
    info = process.get_bug_run_info(
        {
            "job__signature__job_type_name": job_type_name,
            "job__machine_platform__platform": machine_platform,
        }
    )
    assert info.platform == expected_platform
    assert info.os_name == expected_os
    assert info.arch == expected_arch
    assert info.build_type == expected_build_type
