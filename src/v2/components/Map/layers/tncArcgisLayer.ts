import type Layer from '@arcgis/core/layers/Layer';
import FeatureLayer from '@arcgis/core/layers/FeatureLayer';
import ImageryLayer from '@arcgis/core/layers/ImageryLayer';
import ImageryTileLayer from '@arcgis/core/layers/ImageryTileLayer';
import MapImageLayer from '@arcgis/core/layers/MapImageLayer';
import RasterStretchRenderer from '@arcgis/core/renderers/RasterStretchRenderer';
import ClassBreaksRenderer from '@arcgis/core/renderers/ClassBreaksRenderer';
import UniqueValueRenderer from '@arcgis/core/renderers/UniqueValueRenderer';
import RasterColormapRenderer from '@arcgis/core/renderers/RasterColormapRenderer';
import type { CatalogLayer } from '../../../types';
import { buildServiceRootUrl, buildServiceUrl } from '../../../services/tncArcgisService';
import { createNhdPlusFlowlineRenderer, isNhdPlusFlowlinesLayer } from './nhdPlusFlowlinesStyle';
import { attachNhdPlusTerrainElevationFallback } from './nhdPlusFlowlinesTerrainFallback';
import { createPreserveBoundaryRenderer } from '../../Monitoring/internal/boundaryOutlineLayer';
import { isPreserveBoundaryCatalogLayer } from '../../../utils/findPreserveBoundaryCatalogLayer';
import { buildViridisStretchRenderer } from '../../../utils/imagerySliceUtils';
import { isMosaicVariableLayer } from '../../../utils/mosaicCatalogExpand';
import { mosaicRuleForTag } from '../../../services/mosaicSelection';
import { fetchMosaicVariableRange } from '../../../services/mosaicVariableRange';
import { fetchServiceItemRenderer } from '../../../services/serviceItemRenderer';

function sanitizeArcGisBaseUrl(serverBaseUrl: string): string {
  const trimmed = serverBaseUrl.trim().replace(/\/+$/, '');
  return /\/rest\/services$/i.test(trimmed) ? trimmed : `${trimmed}/rest/services`;
}

function buildMapServerServiceUrl(meta: NonNullable<CatalogLayer['catalogMeta']>): string {
  const base = sanitizeArcGisBaseUrl(meta.serverBaseUrl);
  const path = meta.servicePath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return `${base}/${path}/MapServer`;
}

function buildImageServerServiceUrl(meta: NonNullable<CatalogLayer['catalogMeta']>): string {
  const base = sanitizeArcGisBaseUrl(meta.serverBaseUrl);
  const path = meta.servicePath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  return `${base}/${path}/ImageServer`;
}

/**
 * Living Atlas / AGOL tiled ImageServers (e.g. CHELSA on tiledimageservices*)
 * must use ImageryTileLayer — ImageryLayer cannot read their fused tile cache.
 */
export function isTiledImageServerUrl(url: string): boolean {
  return /tiledimageservices/i.test(url);
}

function getFeatureLayerUrlCandidates(meta: NonNullable<CatalogLayer['catalogMeta']>): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (url: string) => {
    const normalized = url.trim().replace(/\/+$/, '');
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push(normalized);
  };

  const preferredUrl = buildServiceUrl(meta);
  pushCandidate(preferredUrl);

  const serviceRootUrl = buildServiceRootUrl(meta).replace(/\/+$/, '');
  if (Number.isInteger(meta.layerIdInService)) {
    pushCandidate(`${serviceRootUrl}/${meta.layerIdInService}`);
  }
  pushCandidate(`${serviceRootUrl}/0`);

  return candidates;
}

async function fetchFeatureServiceLayerUrls(serviceRootUrl: string): Promise<string[]> {
  const normalizedRoot = serviceRootUrl.trim().replace(/\/+$/, '');
  if (!normalizedRoot) return [];
  try {
    const response = await fetch(`${normalizedRoot}?f=json`);
    if (!response.ok) return [];
    const payload: unknown = await response.json();
    if (!payload || typeof payload !== 'object') return [];
    const rawLayers = (payload as { layers?: unknown }).layers;
    if (!Array.isArray(rawLayers)) return [];
    return rawLayers
      .map((layer) => {
        if (!layer || typeof layer !== 'object') return null;
        const id = (layer as { id?: unknown }).id;
        if (typeof id !== 'number' || !Number.isFinite(id)) return null;
        return `${normalizedRoot}/${id}`;
      })
      .filter((url): url is string => !!url);
  } catch {
    return [];
  }
}

function attachFeatureLayerLoadFallback(
  featureLayer: FeatureLayer,
  candidates: string[],
  layerName: string,
): void {
  if (candidates.length === 0) return;
  void featureLayer.load().catch(async (initialError) => {
    const parsedRootMatch = candidates[0].match(/^(.*\/FeatureServer)(?:\/\d+)?$/i);
    const discoveredCandidates = parsedRootMatch
      ? await fetchFeatureServiceLayerUrls(parsedRootMatch[1])
      : [];
    const recoveryCandidates = [...new Set([...candidates.slice(1), ...discoveredCandidates])];

    for (const candidateUrl of recoveryCandidates) {
      try {
        featureLayer.url = candidateUrl;
        await featureLayer.load();
        console.warn(`[TNCArcGIS] Recovered layer load via fallback URL: ${candidateUrl} (${layerName})`);
        return;
      } catch (recoveryError) {
        if (import.meta.env.DEV) {
          console.debug('[TNCArcGIS] Fallback candidate failed', {
            layerName,
            candidateUrl,
            error: recoveryError,
          });
        }
        // Try the next candidate.
      }
    }
    console.error(`[TNCArcGIS] Failed to load FeatureLayer after URL fallbacks (${layerName})`, {
      initialError,
      attemptedUrls: [candidates[0], ...recoveryCandidates],
    });
  });
}

/**
 * One variable of an imagery mosaic (e.g. CHELSA bio12). The ImageServer holds
 * every variable as its own mosaic item, so the layer is filtered to the item
 * whose name carries the tag, then stretched to that item's own value range.
 * Until the range arrives the service default (Bio01's stretch) is drawn.
 */
function createMosaicVariableLayer(options: {
  id: string;
  url: string;
  visible: boolean;
  tag: string;
}): ImageryLayer {
  const { id, url, visible, tag } = options;
  const mosaicRule = mosaicRuleForTag(tag);
  const layer = new ImageryLayer({
    id,
    url,
    visible,
    // Coarse analysis grid: keep hard cell edges when zoomed in.
    interpolation: 'nearest',
    ...(mosaicRule ? { mosaicRule } : {}),
  });

  // A renderer set before the layer loads is discarded by the SDK, so wait.
  void layer.load()
    .then(() => fetchMosaicVariableRange({ url, tag }))
    .then((range) => {
      if (!range || layer.destroyed) return;
      layer.renderer = buildViridisStretchRenderer(range.min, range.max);
    })
    .catch(() => {
      // The service default renderer stays; the legend reports the failure.
    });

  return layer;
}

/**
 * Rehydrate a drawingInfo renderer JSON into the matching ArcGIS renderer.
 * Returns null for unknown/unsupported renderer types (keep service default).
 */
function rendererFromJson(json: Record<string, unknown>): ImageryLayer['renderer'] | null {
  const type = typeof json.type === 'string' ? json.type : '';
  try {
    switch (type) {
      case 'rasterStretch':
      case 'raster-stretch':
        return RasterStretchRenderer.fromJSON(json);
      case 'classBreaks':
      case 'class-breaks':
        return ClassBreaksRenderer.fromJSON(json);
      case 'uniqueValue':
      case 'unique-value':
        return UniqueValueRenderer.fromJSON(json);
      case 'rasterColormap':
      case 'raster-colormap':
        return RasterColormapRenderer.fromJSON(json);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * A fully-transparent stretch renderer. Assigned at construction so the layer
 * draws nothing (instead of flashing the service-default symbology) until the
 * portal-item renderer is fetched and applied. Unlike opacity — which
 * `useMapLayerMembershipSync` sets after construction — the renderer is ours to
 * own, so there's no race.
 */
function transparentPlaceholderRenderer(): ImageryLayer['renderer'] {
  return RasterStretchRenderer.fromJSON({
    type: 'rasterStretch',
    stretchType: 'minMax',
    statistics: [[0, 1, 0.5, 0.25]],
    colorRamp: {
      type: 'algorithmic',
      algorithm: 'esriHSVAlgorithm',
      fromColor: [0, 0, 0, 0],
      toColor: [0, 0, 0, 0],
    },
  });
}

/**
 * Apply the service's saved default renderer (from the portal item drawingInfo)
 * to a URL-based ImageryLayer, which otherwise ignores it. The layer starts with
 * a transparent placeholder renderer; this swaps in the real one once fetched.
 * If the service has no portal renderer, the placeholder is cleared so the
 * service default draws. Best-effort — any failure clears to the default.
 */
function applyServiceItemRenderer(layer: ImageryLayer, imageServerUrl: string): void {
  void fetchServiceItemRenderer(imageServerUrl)
    .then((rendererJson) => {
      if (layer.destroyed) return;
      const renderer = rendererJson ? rendererFromJson(rendererJson) : null;
      // Real renderer when we have one; otherwise clear the placeholder so the
      // service default renders.
      layer.renderer = renderer ?? (null as unknown as ImageryLayer['renderer']);
    })
    .catch(() => {
      if (!layer.destroyed) {
        layer.renderer = null as unknown as ImageryLayer['renderer'];
      }
    });
}

/** Build a map-ready ArcGIS layer for TNC catalog layers. */
export function createTNCArcGISLayer(options: {
  id: string;
  layer: CatalogLayer;
  visible?: boolean;
  whereClause?: string;
  viewMode?: '2d' | '3d';
}): Layer | null {
  const { id, layer, visible = true, whereClause, viewMode = '2d' } = options;
  const meta = layer.catalogMeta;
  if (!meta) return null;

  const definitionExpression = whereClause?.trim() || '1=1';

  const isGbifLayer =
    layer.id === 'dataset-178' ||
    meta.servicePath.toLowerCase().includes('dangermond_preserve_species_occurrences');

  const isNhdPlusFlowlines = isNhdPlusFlowlinesLayer(layer);
  const isPreserveBoundary = isPreserveBoundaryCatalogLayer(layer);

  // FeatureServer layers can use FeatureLayer directly with SQL filtering.
  if (meta.hasFeatureServer) {
    const featureLayerUrlCandidates = getFeatureLayerUrlCandidates(meta);
    const featureLayer = new FeatureLayer({
      id,
      url: featureLayerUrlCandidates[0],
      visible,
      outFields: ['*'],
      definitionExpression,
      // SceneView defaults Z-aware features to absolute-height, which buries
      // hydrography (and similar) under terrain/LiDAR. MapView ignores this.
      elevationInfo: { mode: 'on-the-ground' },
      popupEnabled: !isPreserveBoundary,
      // GBIF has very dense points; use high-contrast symbols and clustering
      // so records are visually obvious at preserve zoom levels.
      // IMPORTANT: Only spread renderer/featureReduction when actually needed.
      // Passing `renderer: undefined` explicitly overrides the service default
      // renderer, causing non-GBIF layers to render nothing.
      ...(isGbifLayer ? {
        renderer: {
          type: 'simple' as const,
          symbol: {
            type: 'simple-marker' as const,
            style: 'circle' as const,
            size: 7,
            color: [22, 163, 74, 0.85],
            outline: {
              color: [255, 255, 255, 1],
              width: 1.2,
            },
          },
        },
        featureReduction: {
          type: 'cluster' as const,
          clusterRadius: '48px',
          labelingInfo: [{
            deconflictionStrategy: 'none' as const,
            labelExpressionInfo: { expression: 'Text($feature.cluster_count, "#,###")' },
            symbol: {
              type: 'text' as const,
              color: 'white',
              haloColor: [0, 0, 0, 0.25],
              haloSize: 1,
              font: { family: 'Arial', size: 11, weight: 'bold' },
            },
            labelPlacement: 'center-center' as const,
          }],
        },
      } : isNhdPlusFlowlines ? {
        renderer: createNhdPlusFlowlineRenderer(viewMode),
        returnZ: true,
      } : isPreserveBoundary ? {
        renderer: createPreserveBoundaryRenderer(),
      } : {}),
    });
    attachFeatureLayerLoadFallback(featureLayer, featureLayerUrlCandidates, layer.name);
    if (isNhdPlusFlowlines && viewMode === '3d') {
      attachNhdPlusTerrainElevationFallback(featureLayer);
    }
    return featureLayer;
  }

  // MapServer fallback: render as MapImageLayer and apply the filter to the sublayer.
  if (meta.hasMapServer) {
    const sublayerId = meta.isMultiLayerService
      ? (Number.isInteger(meta.layerIdInService) ? meta.layerIdInService : 0)
      : 0;
    return new MapImageLayer({
      id,
      url: buildMapServerServiceUrl(meta),
      visible,
      sublayers: [{
        id: sublayerId,
        visible: true,
        definitionExpression,
      }],
    });
  }

  // ImageServer: tiled AGOL/Living Atlas → ImageryTileLayer; otherwise ImageryLayer.
  if (meta.hasImageServer) {
    const url = buildImageServerServiceUrl(meta);
    if (isMosaicVariableLayer(layer) && meta.mosaicTag) {
      return createMosaicVariableLayer({ id, url, visible, tag: meta.mosaicTag });
    }
    if (isTiledImageServerUrl(url) || isTiledImageServerUrl(meta.serverBaseUrl)) {
      return new ImageryTileLayer({
        id,
        url,
        visible,
      });
    }
    const isRasterStack = meta.catalogTag === 'imagery_mosaic';
    const imageryLayer = new ImageryLayer({
      id,
      url,
      visible,
      // Start transparent so the service default never flashes before the
      // portal-item renderer is applied (see applyServiceItemRenderer).
      renderer: transparentPlaceholderRenderer(),
      // Multiband raster stacks are coarse grids. Bilinear resampling blurs
      // cell boundaries when the map zooms past the native resolution.
      ...(isRasterStack ? { interpolation: 'nearest' as const } : {}),
    });
    // Honor the default symbology saved on the portal item (set via the
    // management app's Symbology editor); falls back to the service default.
    applyServiceItemRenderer(imageryLayer, url);
    return imageryLayer;
  }

  return null;
}
