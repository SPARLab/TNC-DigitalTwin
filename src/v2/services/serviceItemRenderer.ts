// ============================================================================
// Default renderer for a self-hosted ImageServer.
//
// Our management app saves a layer's default symbology onto the ArcGIS *portal
// item* drawingInfo (the same place Map Viewer reads). A URL-based ImageryLayer
// does NOT read that item drawingInfo — it renders with the service default —
// so the Twin never reflects those saved defaults. This service fetches the
// item's drawingInfo renderer so the map layer can apply it after load.
//
// Normalization note (important): for a rasterStretch minMax renderer, Map
// Viewer reads the stretch bounds from top-level `min`/`max`. But on a client
// RasterStretchRenderer those top-level fields are coerced into the OUTPUT range
// (outputMin/outputMax), which blows the image out to the top color. The client
// drives the stretch off `customStatistics` (the `statistics` key) instead. So
// we translate min/max → statistics and strip the top-level fields.
// ============================================================================

import IdentityManager from '@arcgis/core/identity/IdentityManager';
import { fetchArcGisJson, isObject } from './tncArcgis/client';

type RendererJson = Record<string, unknown>;

const rendererCache = new Map<string, Promise<RendererJson | null>>();

function portalCandidates(serviceUrl: string): string[] {
  const candidates = new Set<string>();
  try {
    const origin = new URL(serviceUrl).origin;
    candidates.add(`${origin}/portal`);
    candidates.add(origin);
  } catch {
    // ignore invalid URL
  }
  candidates.add('https://www.arcgis.com');
  return Array.from(candidates);
}

function tokenParam(serviceUrl: string): string {
  try {
    const token = IdentityManager.findCredential(serviceUrl)?.token;
    return token ? `&token=${encodeURIComponent(token)}` : '';
  } catch {
    return '';
  }
}

/** Translate a saved renderer into a form a client ImageryLayer renders correctly. */
function normalizeRenderer(renderer: RendererJson): RendererJson {
  const type = typeof renderer.type === 'string' ? renderer.type : '';
  if (type !== 'rasterStretch' && type !== 'raster-stretch') return renderer;

  const j: RendererJson = { ...renderer };
  const min = typeof j.min === 'number' ? j.min : undefined;
  const max = typeof j.max === 'number' ? j.max : undefined;
  const stretchType = typeof j.stretchType === 'string' ? j.stretchType : 'minMax';
  const hasStats = Array.isArray(j.statistics) && j.statistics.length > 0;

  // Only minMax uses explicit endpoints; carry them as customStatistics.
  if (stretchType === 'minMax' && min !== undefined && max !== undefined && max > min && !hasStats) {
    j.statistics = [[min, max, (min + max) / 2, Math.max((max - min) / 4, Number.EPSILON)]];
  }
  // Top-level min/max → outputMin/outputMax on the client; remove them.
  delete j.min;
  delete j.max;
  return j;
}

/**
 * Fetch the ImageServer's default renderer from its portal item drawingInfo.
 * Returns a client-ready renderer JSON, or null if none / unreadable.
 * Failures are not cached so a later call can retry.
 */
export function fetchServiceItemRenderer(imageServerUrl: string): Promise<RendererJson | null> {
  const cached = rendererCache.get(imageServerUrl);
  if (cached) return cached;

  const request = (async (): Promise<RendererJson | null> => {
    const tk = tokenParam(imageServerUrl);

    // 1. ImageServer metadata → serviceItemId (and occasionally drawingInfo).
    let serviceItemId = '';
    try {
      const svc = await fetchArcGisJson(`${imageServerUrl}?f=json${tk}`, 'ImageServer metadata fetch');
      const di = isObject(svc.drawingInfo) ? svc.drawingInfo : null;
      const direct = di && isObject(di.renderer) ? (di.renderer as RendererJson) : null;
      if (direct) return normalizeRenderer(direct);
      serviceItemId = typeof svc.serviceItemId === 'string' ? svc.serviceItemId : '';
    } catch {
      return null;
    }
    if (!serviceItemId.trim()) return null;

    // 2. Portal item data → layerDefinition.drawingInfo.renderer.
    for (const portalBase of portalCandidates(imageServerUrl)) {
      try {
        const dataUrl = `${portalBase}/sharing/rest/content/items/${serviceItemId}/data?f=json${tk}`;
        const data = await fetchArcGisJson(dataUrl, 'ArcGIS item data fetch');
        const ld = isObject(data.layerDefinition) ? data.layerDefinition : null;
        const di = ld && isObject(ld.drawingInfo) ? ld.drawingInfo : null;
        const r = di && isObject(di.renderer) ? (di.renderer as RendererJson) : null;
        if (r) return normalizeRenderer(r);
      } catch {
        // Try the next candidate portal.
      }
    }
    return null;
  })();

  const guarded = request.then((renderer) => {
    if (!renderer) rendererCache.delete(imageServerUrl);
    return renderer;
  });

  rendererCache.set(imageServerUrl, guarded);
  return guarded;
}
