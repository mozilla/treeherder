import unittest

import responses

from treeherder.client.thclient import TreeherderClient


class TreeherderClientTest(unittest.TestCase):
    JOB_RESULTS = [{"jobDetail1": 1}, {"jobDetail2": 2}, {"jobDetail3": 3}]
    PUSHES = [{"push1": 1}, {"push2": 2}, {"push3": 3}]

    @responses.activate
    def test_get_job(self):
        tdc = TreeherderClient()
        url = tdc._get_endpoint_url(tdc.JOBS_ENDPOINT, project="autoland")
        content = {
            "meta": {"count": 3, "repository": "autoland", "offset": 0},
            "results": self.JOB_RESULTS,
        }
        responses.add(responses.GET, url, json=content, status=200)

        jobs = tdc.get_jobs("autoland")
        self.assertEqual(len(jobs), 3)
        self.assertEqual(jobs, self.JOB_RESULTS)

    @responses.activate
    def test_get_pushes(self):
        tdc = TreeherderClient()
        url = tdc._get_endpoint_url(tdc.PUSH_ENDPOINT, project="autoland")
        content = {
            "meta": {"count": 3, "repository": "autoland", "offset": 0},
            "results": self.PUSHES,
        }
        responses.add(responses.GET, url, json=content, status=200)

        pushes = tdc.get_pushes("autoland")
        self.assertEqual(len(pushes), 3)
        self.assertEqual(pushes, self.PUSHES)

    @responses.activate
    def test_get_jobs_paginated_exact_multiple_of_max_count(self):
        tdc = TreeherderClient()
        tdc.MAX_COUNT = 2
        url = tdc._get_endpoint_url(tdc.JOBS_ENDPOINT, project="autoland")
        responses.add(
            responses.GET,
            url,
            match=[responses.matchers.query_param_matcher({"count": "2", "offset": "0"})],
            json={"meta": {"count": 2, "offset": 0}, "results": [{"id": 1}, {"id": 2}]},
            status=200,
        )
        responses.add(
            responses.GET,
            url,
            match=[responses.matchers.query_param_matcher({"count": "2", "offset": "2"})],
            json={"meta": {"count": 2, "offset": 2}, "results": [{"id": 3}, {"id": 4}]},
            status=200,
        )

        jobs = tdc.get_jobs("autoland", count=4)
        self.assertEqual(jobs, [{"id": 1}, {"id": 2}, {"id": 3}, {"id": 4}])
        self.assertEqual(len(responses.calls), 2)
        self.assertEqual(responses.calls[0].request.params, {"count": "2", "offset": "0"})
        self.assertEqual(responses.calls[1].request.params, {"count": "2", "offset": "2"})

    @responses.activate
    def test_get_jobs_paginated_non_multiple_of_max_count(self):
        tdc = TreeherderClient()
        tdc.MAX_COUNT = 2
        url = tdc._get_endpoint_url(tdc.JOBS_ENDPOINT, project="autoland")
        responses.add(
            responses.GET,
            url,
            match=[responses.matchers.query_param_matcher({"count": "2", "offset": "0"})],
            json={"meta": {"count": 2, "offset": 0}, "results": [{"id": 1}, {"id": 2}]},
            status=200,
        )
        responses.add(
            responses.GET,
            url,
            match=[responses.matchers.query_param_matcher({"count": "1", "offset": "2"})],
            json={"meta": {"count": 1, "offset": 2}, "results": [{"id": 3}]},
            status=200,
        )

        jobs = tdc.get_jobs("autoland", count=3)
        self.assertEqual(jobs, [{"id": 1}, {"id": 2}, {"id": 3}])
        self.assertEqual(len(responses.calls), 2)
        self.assertEqual(responses.calls[1].request.params, {"count": "1", "offset": "2"})

    @responses.activate
    def test_get_jobs_paginated_count_none(self):
        tdc = TreeherderClient()
        tdc.MAX_COUNT = 2
        url = tdc._get_endpoint_url(tdc.JOBS_ENDPOINT, project="autoland")
        responses.add(
            responses.GET,
            url,
            match=[responses.matchers.query_param_matcher({"count": "2", "offset": "0"})],
            json={"meta": {"count": 2, "offset": 0}, "results": [{"id": 1}, {"id": 2}]},
            status=200,
        )
        responses.add(
            responses.GET,
            url,
            match=[responses.matchers.query_param_matcher({"count": "2", "offset": "2"})],
            json={"meta": {"count": 1, "offset": 2}, "results": [{"id": 3}]},
            status=200,
        )

        jobs = tdc.get_jobs("autoland", count=None)
        self.assertEqual(jobs, [{"id": 1}, {"id": 2}, {"id": 3}])
        self.assertEqual(len(responses.calls), 2)

    @responses.activate
    def test_get_pushes_paginated_exact_multiple_of_max_count(self):
        tdc = TreeherderClient()
        tdc.MAX_COUNT = 2
        url = tdc._get_endpoint_url(tdc.PUSH_ENDPOINT, project="autoland")
        responses.add(
            responses.GET,
            url,
            match=[responses.matchers.query_param_matcher({"count": "2", "offset": "0"})],
            json={"meta": {"count": 2, "offset": 0}, "results": [{"id": 1}, {"id": 2}]},
            status=200,
        )
        responses.add(
            responses.GET,
            url,
            match=[responses.matchers.query_param_matcher({"count": "2", "offset": "2"})],
            json={"meta": {"count": 2, "offset": 2}, "results": [{"id": 3}, {"id": 4}]},
            status=200,
        )

        pushes = tdc.get_pushes("autoland", count=4)
        self.assertEqual(pushes, [{"id": 1}, {"id": 2}, {"id": 3}, {"id": 4}])
        self.assertEqual(len(responses.calls), 2)


if __name__ == "__main__":
    unittest.main()
