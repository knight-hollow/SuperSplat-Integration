import { Events } from './events';

type UrlImportStage = 'connecting' | 'downloading' | 'importing';

type UrlImportProgress = {
    stage: UrlImportStage;
    receivedBytes: number;
    totalBytes: number | null;
};

type UrlImportOptions = {
    signal?: AbortSignal;
    onProgress?: (progress: UrlImportProgress) => void;
};

const abortError = () => new DOMException('Import aborted', 'AbortError');

/**
 * Download a file over HTTP and hand it to the normal SuperSplat import entry
 * point, so URL-hosted assets go through exactly the same format routing,
 * GS4/V-PCC file-handler takeover and cleanup path as drag-drop or the file
 * picker. Streaming the response body (instead of letting `importFiles` fetch
 * the URL itself) is what makes byte progress and cancellation possible.
 */
const importFileFromUrl = async (
    events: Events,
    url: string,
    filename: string,
    options: UrlImportOptions = {}
): Promise<File> => {
    const { signal, onProgress } = options;
    const report = (stage: UrlImportStage, receivedBytes: number, totalBytes: number | null) => {
        onProgress?.({ stage, receivedBytes, totalBytes });
    };

    if (signal?.aborted) {
        throw abortError();
    }

    report('connecting', 0, null);

    const response = await fetch(url, { signal });
    if (!response.ok) {
        throw new Error(`Asset fetch failed for '${url}': HTTP ${response.status} ${response.statusText}`);
    }

    const declaredLength = Number(response.headers.get('content-length'));
    const totalBytes = Number.isFinite(declaredLength) && declaredLength > 0 ? declaredLength : null;

    let file: File;

    if (response.body) {
        const reader = response.body.getReader();
        const chunks: BlobPart[] = [];
        let receivedBytes = 0;

        report('downloading', 0, totalBytes);

        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                chunks.push(value);
                receivedBytes += value.byteLength;
                report('downloading', receivedBytes, totalBytes);
            }
        } finally {
            reader.releaseLock();
        }

        file = new File(chunks, filename, { type: 'application/octet-stream' });
    } else {
        const blob = await response.blob();
        file = new File([blob], filename, { type: 'application/octet-stream' });
        report('downloading', file.size, totalBytes ?? file.size);
    }

    if (signal?.aborted) {
        throw abortError();
    }

    report('importing', file.size, totalBytes ?? file.size);

    await events.invoke('import', [{ filename, contents: file }]);

    return file;
};

export { importFileFromUrl };
export type { UrlImportOptions, UrlImportProgress, UrlImportStage };
