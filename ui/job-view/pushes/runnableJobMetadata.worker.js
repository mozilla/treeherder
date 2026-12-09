function chunkPattern(label, chunks) {
  if (!/-\d+$/.test(label)) return label;
  if (Number.isInteger(chunks) && chunks > 1)
    return label.replace(/-\d+$/, `-*/${chunks}`);
  return chunks?.total > 1 ? label.replace(/-\d+$/, '-*') : label;
}

export function getPickerMetadata(graph) {
  return Object.fromEntries(
    Object.entries(graph).flatMap(([label, node]) => {
      const { task } = node;
      const extra = task?.extra;
      const treeherder = extra?.treeherder;
      if (!treeherder) return [];

      const chunks = extra.chunks;
      const isConfirmFailure = label.endsWith('-cf');
      const metadata = {
        chunkPattern: isConfirmFailure ? label : chunkPattern(label, chunks),
      };
      return [[label, metadata]];
    }),
  );
}

if (typeof WorkerGlobalScope !== 'undefined') {
  self.onmessage = ({ data: url }) => {
    const request = new XMLHttpRequest();
    request.open('GET', url);
    request.responseType = 'json';
    request.onprogress = ({ lengthComputable, loaded, total }) => {
      if (lengthComputable && total > 0) {
        self.postMessage({ progress: loaded / total });
      }
    };
    request.onload = () => {
      try {
        if (request.status < 200 || request.status >= 300) {
          throw new Error(`Task graph returned ${request.status}`);
        }
        if (!request.response) throw new Error('Invalid task graph JSON');
        self.postMessage({ metadata: getPickerMetadata(request.response) });
      } catch (error) {
        self.postMessage({ error: error.message });
      }
    };
    request.onerror = () => {
      self.postMessage({ error: 'Unable to download the task graph' });
    };
    request.send();
  };
}
