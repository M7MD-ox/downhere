/**
 * DownMe API Client
 * Interfaces with backend endpoints for media extraction, streaming downloads,
 * multi-photo ZIP bundling, system health probes, and updater.
 */

export class ApiClient {
  constructor(baseUrl = '') {
    this.baseUrl = '';
    if (baseUrl) {
      this.baseUrl = this._backendOrigin(baseUrl);
      return;
    }
    if (typeof window === 'undefined') return;
    try {
      const saved = window.localStorage.getItem('downme_backend_origin');
      if (saved) this.baseUrl = this._backendOrigin(saved);
      const requested = new URLSearchParams(window.location.search).get('backend_url');
      if (requested) {
        const origin = this._backendOrigin(requested);
        if (origin !== this.baseUrl && window.confirm('Send media links to ' + origin + ' for processing?')) {
          this.setBaseUrl(origin);
        }
      }
    } catch {
      // Invalid overrides or unavailable storage leave the default server in use.
    }
  }

  _backendOrigin(url) {
    const parsed = new URL(url);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
      throw new Error('Use an HTTPS backend or a local development server.');
    }
    return parsed.origin;
  }

  setBaseUrl(url) {
    this.baseUrl = url ? this._backendOrigin(url) : '';
    try {
      window.localStorage.setItem('downme_backend_origin', this.baseUrl);
    } catch {
      // The in-memory setting is sufficient for this session.
    }
  }

  getBaseUrl() {
    return this.baseUrl;
  }

  /**
   * Extract metadata and available formats for a given media URL.
   * @param {string} url - Target media URL
   * @returns {Promise<Object>} Extraction result
   */
  async extractMedia(url, signal) {
    if (!url || typeof url !== 'string') {
      throw new Error('Please provide a valid media URL.');
    }

    const endpoint = `${this.baseUrl}/api/extract`;
    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        signal,
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({ url: url.trim() })
      });

      const data = await response.json().catch(() => null);

      if (!response.ok) {
        const errorMsg = data?.detail || data?.error || `Extraction failed with status ${response.status}`;
        throw new Error(errorMsg);
      }

      if (!data || data.success === false || data.status === 'error' || !data.formats) {
        throw new Error(data?.error || 'Unable to extract media from the provided URL.');
      }

      if (this.baseUrl && data.previewUrl?.startsWith('/api/')) {
        data.previewUrl = this.baseUrl + data.previewUrl;
      }
      return data;
    } catch (err) {
      if (err.name === 'TypeError' && err.message.includes('fetch')) {
        throw new Error('Unable to connect to the DownMe server. Please ensure the backend is running.');
      }
      throw err;
    }
  }

  /**
   * Build the download URL with query parameters.
   * @param {Object} options
   * @returns {string} Fully qualified download URL
   */
  buildDownloadUrl({
    url,
    formatId = 'auto',
    mediaType = 'video',
    trimStart = null,
    trimEnd = null,
    embedCover = true,
    subtitleLang = null,
    subtitleExt = 'srt',
    filename = null,
    itemIndex = null,
    inline = false
  }) {
    const params = new URLSearchParams();
    params.set('url', url);
    params.set('formatId', formatId);
    params.set('mediaType', mediaType);

    if (trimStart != null) params.set('trimStart', trimStart);
    if (trimEnd != null) params.set('trimEnd', trimEnd);
    if (embedCover !== undefined) params.set('embedCover', String(embedCover));
    if (mediaType === 'subtitles' && subtitleLang) {
      params.set('subtitleLang', subtitleLang);
      params.set('subtitleExt', subtitleExt);
    }
    if (itemIndex !== undefined && itemIndex !== null) {
      params.set('itemIndex', String(itemIndex));
    }
    if (filename) params.set('filename', filename);
    if (inline) params.set('inline', '1');

    return `${this.baseUrl}/api/download?${params.toString()}`;
  }

  /**
   * Trigger direct streaming download in the browser.
   * @param {Object} options
   */
  triggerDownload(options) {
    const downloadUrl = this.buildDownloadUrl(options);
    
    // Create hidden anchor to initiate browser download without navigating away
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.setAttribute('download', '');
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
    }, 2000);
  }

  /**
   * Download multi-photo album as a ZIP archive.
   * @param {string} albumTitle
   * @param {Array<{url: string, filename?: string}>} items
   */
  async downloadAlbumZip(albumTitle, items) {
    if (!items || !items.length) {
      throw new Error('No photos selected for ZIP download.');
    }

    const endpoint = `${this.baseUrl}/api/download/zip`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        albumTitle: albumTitle || 'downhere_Album',
        items: items.map((item, idx) => ({
          index: idx + 1,
          url: item.url,
          filename: item.filename || `photo_${String(idx + 1).padStart(2, '0')}.jpg`
        }))
      })
    });

    if (!response.ok) {
      const failure = await response.json().catch(() => null);
      throw new Error(typeof failure?.detail === 'string' ? failure.detail : 'Failed to generate the complete ZIP archive.');
    }

    if (!response.headers.get('content-type')?.includes('application/zip')) {
      throw new Error('Invalid album response.');
    }
    const blob = await response.blob();
    if (!blob.size) throw new Error('The album was empty.');
    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = `${albumTitle || 'album'}.zip`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      window.URL.revokeObjectURL(downloadUrl);
      document.body.removeChild(a);
    }, 2000);
  }

  /**
   * Query platform health and probe latencies.
   * @returns {Promise<Object>} Health response
   */
  async fetchHealth() {
    const endpoint = `${this.baseUrl}/api/health`;
    try {
      const response = await fetch(endpoint, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        cache: 'no-cache'
      });
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    }
  }

  /**
   * Trigger 1-click extractor self-healing updater.
   * @returns {Promise<Object>} Update response
   */
  async triggerUpdate() {
    const endpoint = `${this.baseUrl}/api/system/update`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Accept': 'application/json' }
    });
    return await response.json();
  }
}

export const api = new ApiClient();
