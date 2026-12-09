describe('runnable job metadata worker', () => {
  const artifact = 'https://taskcluster.example.com/full-task-graph.json';
  const originalOnMessage = self.onmessage;
  const originalWorkerGlobalScope = global.WorkerGlobalScope;
  let request;

  beforeEach(async () => {
    global.WorkerGlobalScope = class WorkerGlobalScope {};
    request = { open: jest.fn(), send: jest.fn(), status: 200 };
    jest.spyOn(global, 'XMLHttpRequest').mockImplementation(() => request);
    jest.spyOn(self, 'postMessage').mockImplementation(() => {});
    await jest.isolateModulesAsync(async () => {
      await import('../../../ui/job-view/pushes/runnableJobMetadata.worker');
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    self.onmessage = originalOnMessage;
    global.WorkerGlobalScope = originalWorkerGlobalScope;
  });

  test('reports download progress and projects metadata, including legacy chunk counts', () => {
    const label = 'test-linux64/opt-mochitest-media-2';
    const unchunked = 'test-linux64/opt-single-task-2';
    request.response = {
      [label]: { task: { extra: { treeherder: { tier: 1 }, chunks: 4 } } },
      [unchunked]: {
        task: { extra: { treeherder: { tier: 1 }, chunks: { total: 1 } } },
      },
      'not-indexed-in-treeherder': { task: {} },
    };

    self.onmessage({ data: artifact });

    expect(request.open).toHaveBeenCalledWith('GET', artifact);
    expect(request.responseType).toBe('json');
    expect(request.send).toHaveBeenCalled();
    request.onprogress({ lengthComputable: false, loaded: 5, total: 0 });
    expect(self.postMessage).not.toHaveBeenCalled();
    request.onprogress({ lengthComputable: true, loaded: 5, total: 20 });
    expect(self.postMessage).toHaveBeenCalledWith({ progress: 0.25 });
    request.onload();
    expect(self.postMessage).toHaveBeenLastCalledWith({
      metadata: {
        [label]: {
          tier: 1,
          chunkPattern: 'test-linux64/opt-mochitest-media-*/4',
          specialized: false,
          buildDependency: undefined,
        },
        [unchunked]: {
          tier: 1,
          chunkPattern: unchunked,
          specialized: false,
          buildDependency: undefined,
        },
      },
    });
  });

  test('reports a missing graph artifact to the picker', () => {
    request.status = 404;

    self.onmessage({ data: artifact });
    request.onload();

    expect(self.postMessage).toHaveBeenCalledWith({
      error: 'Task graph returned 404',
    });
  });
});
