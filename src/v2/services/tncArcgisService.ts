import type { CatalogLayer } from '../types';
import { fetchArcGisJson, isObject } from './tncArcgis/client';
import { normalizeArcGisDescription, prepareArcGisHtml } from './tncArcgis/normalizers';
import { runWithFeatureLayerFallback } from './tncArcgis/queries';
import { fetchMosaicVariableRange } from './mosaicVariableRange';
import { fetchServiceItemRenderer } from './serviceItemRenderer';

export interface LayerSchema {
  fields: Array<Record<string, unknown>>;
  geometryType?: string;
  extent?: Record<string, unknown>;
  description?: string;
  copyrightText?: string;
}

export interface FeatureQueryResult {
  features: Array<Record<string, unknown>>;
  count: number;
}

export interface ArcGISLegendItem {
  label: string;
  value?: string | number;
  imageData?: string;
  imageUrl?: string;
  contentType?: string;
  width?: number;
  height?: number;
  swatchColor?: string;
  minValue?: number;
  maxValue?: number;
}

export interface ArcGISLayerLegend {
  layerId: number;
  layerName: string;
  rendererType: 'simple' | 'uniqueValue' | 'classBreaks' | 'continuous';
  filterField?: string;
  items: ArcGISLegendItem[];
  /** CSS linear-gradient for continuous color ramps */
  gradientCss?: string;
  rampTitle?: string;
  rampLowLabel?: string;
  rampHighLabel?: string;
}

export interface ImageServerDimension {
  name: string;
  description?: string;
  values: number[];
  intervalUnit?: string;
}

export interface ImageServerVariable {
  name: string;
  description?: string;
  unit?: string;
  min?: number;
  max?: number;
  dimensions: ImageServerDimension[];
}

export interface ImageServerMultidimensionalInfo {
  variables: ImageServerVariable[];
}

export interface FetchLayerLegendOptions {
  variableName?: string;
}

function getPortalCandidatesFromServiceUrl(serviceRootUrl: string): string[] {
  const candidates = new Set<string>();
  candidates.add('https://www.arcgis.com');

  try {
    const serviceOrigin = new URL(serviceRootUrl).origin;
    candidates.add(`${serviceOrigin}/portal`);
    candidates.add(serviceOrigin);
  } catch {
    // ignore invalid URL
  }

  return Array.from(candidates);
}

async function fetchArcGisItemDescription(serviceRootUrl: string, serviceItemId: string): Promise<string | null> {
  if (!serviceItemId.trim()) return null;

  const portals = getPortalCandidatesFromServiceUrl(serviceRootUrl);
  for (const portalBase of portals) {
    try {
      const itemUrl = `${portalBase}/sharing/rest/content/items/${serviceItemId}?f=json`;
      const itemJson = await fetchArcGisJson(itemUrl, 'ArcGIS item metadata fetch failed');
      const snippet = prepareArcGisHtml(itemJson.snippet);
      const description = prepareArcGisHtml(itemJson.description);

      if (snippet && description) {
        const normalizedSnippet = snippet.replace(/<[^>]+>/g, ' ').toLowerCase();
        const normalizedDescription = description.replace(/<[^>]+>/g, ' ').toLowerCase();
        return normalizedDescription.includes(normalizedSnippet.trim())
          ? description
          : `${snippet}\n${description}`;
      }
      if (snippet) return snippet;
      if (description) return description;
    } catch {
      // Try next candidate portal.
    }
  }

  return null;
}

function toCssRgba(color: unknown): string | undefined {
  if (!Array.isArray(color) || color.length < 3) return undefined;
  const [r, g, b, a] = color;
  if (typeof r !== 'number' || typeof g !== 'number' || typeof b !== 'number') return undefined;
  const alpha = typeof a === 'number' ? Math.max(0, Math.min(1, a / 255)) : 1;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function getSymbolSwatchColor(symbol: unknown): string | undefined {
  if (!isObject(symbol)) return undefined;
  const fillColor = toCssRgba(symbol.color);
  if (fillColor) return fillColor;
  if (isObject(symbol.outline)) {
    const outlineColor = toCssRgba(symbol.outline.color);
    if (outlineColor) return outlineColor;
  }
  return undefined;
}

function encodeSvgToBase64(svg: string): string {
  if (typeof btoa !== 'function') return '';
  const bytes = new TextEncoder().encode(svg);
  let binary = '';
  bytes.forEach(byte => {
    binary += String.fromCharCode(byte);
  });
  return btoa(binary);
}

function parseNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function parseSvgColor(color: unknown, fallback: string): string {
  if (typeof color === 'string' && color.trim()) return color.trim();
  if (!Array.isArray(color) || color.length < 3) return fallback;
  const [r, g, b, a] = color;
  if (typeof r !== 'number' || typeof g !== 'number' || typeof b !== 'number') return fallback;
  const alpha = typeof a === 'number' ? Math.max(0, Math.min(1, a / 255)) : 1;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function mapSimpleMarkerStyle(style: string | undefined): string {
  const normalized = (style || '').toLowerCase();
  if (normalized.includes('cross')) return 'cross';
  if (normalized.includes('x')) return 'x';
  if (normalized.includes('diamond')) return 'diamond';
  if (normalized.includes('triangle')) return 'triangle';
  if (normalized.includes('square')) return 'square';
  return 'circle';
}

function buildSimpleMarkerSvg(symbol: Record<string, unknown>): Partial<ArcGISLegendItem> | null {
  const size = parseNumber(symbol.size, 12);
  const strokeWidth = parseNumber(isObject(symbol.outline) ? symbol.outline.width : undefined, 1.5);
  const pad = Math.max(2, strokeWidth + 1);
  const box = Math.max(18, Math.round(size + pad * 2));
  const center = box / 2;
  const half = size / 2;
  const fill = parseSvgColor(symbol.color, 'rgba(156, 163, 175, 0.8)');
  const outlineColor = parseSvgColor(isObject(symbol.outline) ? symbol.outline.color : undefined, '#4b5563');
  const style = mapSimpleMarkerStyle(typeof symbol.style === 'string' ? symbol.style : undefined);

  let shape = '';
  if (style === 'cross') {
    shape = `<line x1="${center}" y1="${center - half}" x2="${center}" y2="${center + half}" stroke="${outlineColor}" stroke-width="${strokeWidth}" stroke-linecap="round"/><line x1="${center - half}" y1="${center}" x2="${center + half}" y2="${center}" stroke="${outlineColor}" stroke-width="${strokeWidth}" stroke-linecap="round"/>`;
  } else if (style === 'x') {
    shape = `<line x1="${center - half}" y1="${center - half}" x2="${center + half}" y2="${center + half}" stroke="${outlineColor}" stroke-width="${strokeWidth}" stroke-linecap="round"/><line x1="${center + half}" y1="${center - half}" x2="${center - half}" y2="${center + half}" stroke="${outlineColor}" stroke-width="${strokeWidth}" stroke-linecap="round"/>`;
  } else if (style === 'square') {
    shape = `<rect x="${center - half}" y="${center - half}" width="${size}" height="${size}" fill="${fill}" stroke="${outlineColor}" stroke-width="${strokeWidth}"/>`;
  } else if (style === 'diamond') {
    shape = `<polygon points="${center},${center - half} ${center + half},${center} ${center},${center + half} ${center - half},${center}" fill="${fill}" stroke="${outlineColor}" stroke-width="${strokeWidth}"/>`;
  } else if (style === 'triangle') {
    shape = `<polygon points="${center},${center - half} ${center + half},${center + half} ${center - half},${center + half}" fill="${fill}" stroke="${outlineColor}" stroke-width="${strokeWidth}"/>`;
  } else {
    shape = `<circle cx="${center}" cy="${center}" r="${half}" fill="${fill}" stroke="${outlineColor}" stroke-width="${strokeWidth}"/>`;
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${box}" height="${box}" viewBox="0 0 ${box} ${box}">${shape}</svg>`;
  const imageData = encodeSvgToBase64(svg);
  if (!imageData) return null;
  return {
    imageData,
    contentType: 'image/svg+xml',
    width: box,
    height: box,
    swatchColor: fill,
  };
}

function buildSimpleLineSvg(symbol: Record<string, unknown>): Partial<ArcGISLegendItem> | null {
  const width = 26;
  const height = 18;
  const strokeWidth = parseNumber(symbol.width, 2);
  const stroke = parseSvgColor(symbol.color, '#4b5563');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><line x1="3" y1="${height / 2}" x2="${width - 3}" y2="${height / 2}" stroke="${stroke}" stroke-width="${strokeWidth}" stroke-linecap="round"/></svg>`;
  const imageData = encodeSvgToBase64(svg);
  if (!imageData) return null;
  return {
    imageData,
    contentType: 'image/svg+xml',
    width,
    height,
    swatchColor: stroke,
  };
}

function buildSimpleFillSvg(symbol: Record<string, unknown>): Partial<ArcGISLegendItem> | null {
  const width = 22;
  const height = 18;
  const fill = parseSvgColor(symbol.color, 'rgba(156, 163, 175, 0.7)');
  const outlineColor = parseSvgColor(isObject(symbol.outline) ? symbol.outline.color : undefined, '#4b5563');
  const outlineWidth = parseNumber(isObject(symbol.outline) ? symbol.outline.width : undefined, 1.2);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect x="2" y="2" width="${width - 4}" height="${height - 4}" fill="${fill}" stroke="${outlineColor}" stroke-width="${outlineWidth}"/></svg>`;
  const imageData = encodeSvgToBase64(svg);
  if (!imageData) return null;
  return {
    imageData,
    contentType: 'image/svg+xml',
    width,
    height,
    swatchColor: fill,
  };
}

function deriveSymbolLegendVisual(symbol: unknown): Partial<ArcGISLegendItem> {
  if (!isObject(symbol)) return {};
  const rawType = typeof symbol.type === 'string' ? symbol.type.toLowerCase() : '';
  const swatchColor = getSymbolSwatchColor(symbol);

  if (rawType === 'esripms' || rawType === 'picture-marker') {
    const url = typeof symbol.url === 'string' && symbol.url.trim() ? symbol.url : undefined;
    const imageData = typeof symbol.imageData === 'string' && symbol.imageData.trim()
      ? symbol.imageData : undefined;
    const contentType = typeof symbol.contentType === 'string' && symbol.contentType.trim()
      ? symbol.contentType : undefined;
    const width = typeof symbol.width === 'number' ? symbol.width : undefined;
    const height = typeof symbol.height === 'number' ? symbol.height : undefined;
    return { imageUrl: url, imageData, contentType, width, height, swatchColor };
  }
  if (rawType === 'esrisms' || rawType === 'simple-marker') {
    const markerVisual = buildSimpleMarkerSvg(symbol);
    return markerVisual ? { ...markerVisual, swatchColor } : { swatchColor };
  }
  if (rawType === 'esrisls' || rawType === 'simple-line') {
    const lineVisual = buildSimpleLineSvg(symbol);
    return lineVisual ? { ...lineVisual, swatchColor } : { swatchColor };
  }
  if (rawType === 'esrisfs' || rawType === 'simple-fill') {
    const fillVisual = buildSimpleFillSvg(symbol);
    return fillVisual ? { ...fillVisual, swatchColor } : { swatchColor };
  }
  return { swatchColor };
}

function resolveArcGisAssetUrl(assetUrl: string | undefined, baseUrl: string): string | undefined {
  if (!assetUrl) return undefined;
  const trimmed = assetUrl.trim();
  if (!trimmed) return undefined;
  try {
    return new URL(trimmed, `${baseUrl.replace(/\/+$/, '')}/`).toString();
  } catch {
    return trimmed;
  }
}

function sanitizeArcGisBaseUrl(serverBaseUrl: string): string {
  const trimmed = serverBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('Invalid service URL: missing server base URL');
  }

  return /\/rest\/services$/i.test(trimmed) ? trimmed : `${trimmed}/rest/services`;
}

/** Build full service URL from catalog metadata */
export function buildServiceUrl(meta: CatalogLayer['catalogMeta']): string {
  if (!meta) {
    throw new Error('Invalid service URL: missing catalog metadata');
  }

  const base = sanitizeArcGisBaseUrl(meta.serverBaseUrl);
  const path = meta.servicePath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!path) {
    throw new Error('Invalid service URL: missing service path');
  }

  const type = meta.hasFeatureServer ? 'FeatureServer'
    : meta.hasMapServer ? 'MapServer'
      : meta.hasImageServer ? 'ImageServer'
        : null;

  if (!type) {
    throw new Error('Invalid service URL: no ArcGIS service type configured');
  }

  const serviceUrl = `${base}/${path}/${type}`;
  if (type === 'ImageServer') {
    return serviceUrl;
  }

  // Prefer explicit catalog/discovery layer IDs when present. Many valid public
  // FeatureServer services use non-zero IDs as their only layer (e.g. /7, /8, /9).
  // Keep layer 0 as the conservative fallback when metadata does not provide one.
  const layerId = Number.isInteger(meta.layerIdInService) ? meta.layerIdInService : 0;
  return `${serviceUrl}/${layerId}`;
}

/** Build service-level ArcGIS REST URL (without /layerId suffix). */
export function buildServiceRootUrl(meta: CatalogLayer['catalogMeta']): string {
  if (!meta) {
    throw new Error('Invalid service URL: missing catalog metadata');
  }

  const base = sanitizeArcGisBaseUrl(meta.serverBaseUrl);
  const path = meta.servicePath.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!path) {
    throw new Error('Invalid service URL: missing service path');
  }

  const type = meta.hasFeatureServer ? 'FeatureServer'
    : meta.hasMapServer ? 'MapServer'
      : meta.hasImageServer ? 'ImageServer'
        : null;

  if (!type) {
    throw new Error('Invalid service URL: no ArcGIS service type configured');
  }

  return `${base}/${path}/${type}`;
}

function parseLegendEndpointLayers(
  payload: Record<string, unknown>,
  legendBaseUrl: string,
): ArcGISLayerLegend[] {
  const rawLayers = payload.layers;
  if (!Array.isArray(rawLayers)) return [];

  return rawLayers
    .map((raw): ArcGISLayerLegend | null => {
      if (!isObject(raw)) return null;
      const layerId = raw.layerId;
      if (typeof layerId !== 'number' || !Number.isFinite(layerId)) return null;

      const layerName = typeof raw.layerName === 'string' && raw.layerName.trim()
        ? raw.layerName.trim()
        : `Layer ${layerId}`;

      const legendRaw = Array.isArray(raw.legend) ? raw.legend : [];
      const items: ArcGISLegendItem[] = legendRaw
        .map((entry): ArcGISLegendItem | null => {
          if (!isObject(entry)) return null;
          const label = typeof entry.label === 'string' ? entry.label.trim() : '';
          const imageData = typeof entry.imageData === 'string' && entry.imageData.trim()
            ? entry.imageData
            : undefined;
          const rawImageUrl = typeof entry.url === 'string' ? entry.url : undefined;
          const imageUrl = resolveArcGisAssetUrl(rawImageUrl, legendBaseUrl);
          const contentType = typeof entry.contentType === 'string' ? entry.contentType : undefined;
          const width = typeof entry.width === 'number' && Number.isFinite(entry.width) ? entry.width : undefined;
          const height = typeof entry.height === 'number' && Number.isFinite(entry.height) ? entry.height : undefined;
          return {
            label: label || 'Legend item',
            imageData,
            imageUrl,
            contentType,
            width,
            height,
          };
        })
        .filter((entry): entry is ArcGISLegendItem => !!entry);

      return {
        layerId,
        layerName,
        rendererType: items.length > 1 ? 'uniqueValue' : 'simple',
        items,
      };
    })
    .filter((layer): layer is ArcGISLayerLegend => !!layer);
}

function parseRendererLegend(
  payload: Record<string, unknown>,
  fallbackLayerId: number,
  layerBaseUrl: string,
): ArcGISLayerLegend | null {
  const layerName = typeof payload.name === 'string' && payload.name.trim()
    ? payload.name.trim()
    : `Layer ${fallbackLayerId}`;

  const drawingInfo = isObject(payload.drawingInfo) ? payload.drawingInfo : null;
  const renderer = drawingInfo && isObject(drawingInfo.renderer) ? drawingInfo.renderer : null;
  if (!renderer) return null;

  const rendererType = typeof renderer.type === 'string' ? renderer.type : '';
  if (rendererType === 'uniqueValue') {
    const uniqueValueInfos = Array.isArray(renderer.uniqueValueInfos) ? renderer.uniqueValueInfos : [];
    const filterField = typeof renderer.field1 === 'string' && renderer.field1.trim()
      ? renderer.field1
      : (typeof renderer.field === 'string' && renderer.field.trim() ? renderer.field : undefined);
    const items: ArcGISLegendItem[] = uniqueValueInfos
      .map((entry): ArcGISLegendItem | null => {
        if (!isObject(entry)) return null;
        const label = typeof entry.label === 'string' ? entry.label.trim() : '';
        const value = typeof entry.value === 'string' || typeof entry.value === 'number'
          ? entry.value
          : undefined;
        const symbolVisual = deriveSymbolLegendVisual(entry.symbol);
        const imageUrl = resolveArcGisAssetUrl(symbolVisual.imageUrl, layerBaseUrl);
        return {
          label: label || (value !== undefined ? String(value) : 'Legend item'),
          value,
          ...symbolVisual,
          imageUrl,
        };
      })
      .filter((entry): entry is ArcGISLegendItem => !!entry);

    return {
      layerId: fallbackLayerId,
      layerName,
      rendererType: 'uniqueValue',
      filterField,
      items,
    };
  }

  if (rendererType === 'classBreaks') {
    const classBreakInfos = Array.isArray(renderer.classBreakInfos) ? renderer.classBreakInfos : [];
    const items: ArcGISLegendItem[] = classBreakInfos
      .map((entry): ArcGISLegendItem | null => {
        if (!isObject(entry)) return null;
        const label = typeof entry.label === 'string' ? entry.label.trim() : '';
        const minValue = typeof entry.classMinValue === 'number' ? entry.classMinValue : undefined;
        const maxValue = typeof entry.classMaxValue === 'number' ? entry.classMaxValue : undefined;
        const symbolVisual = deriveSymbolLegendVisual(entry.symbol);
        const imageUrl = resolveArcGisAssetUrl(symbolVisual.imageUrl, layerBaseUrl);
        return {
          label: label || 'Range',
          minValue,
          maxValue,
          ...symbolVisual,
          imageUrl,
        };
      })
      .filter((entry): entry is ArcGISLegendItem => !!entry);

    return {
      layerId: fallbackLayerId,
      layerName,
      rendererType: 'classBreaks',
      items,
    };
  }

  const simpleLabel = typeof renderer.label === 'string' && renderer.label.trim()
    ? renderer.label.trim()
    : layerName;
  const simpleSymbolVisual = deriveSymbolLegendVisual(renderer.symbol);
  const imageUrl = resolveArcGisAssetUrl(simpleSymbolVisual.imageUrl, layerBaseUrl);
  return {
    layerId: fallbackLayerId,
    layerName,
    rendererType: 'simple',
    items: [{
      label: simpleLabel,
      ...simpleSymbolVisual,
      imageUrl,
    }],
  };
}

/** Fetch legend entries for the selected ArcGIS layer. */
export async function fetchLayerLegend(
  meta: CatalogLayer['catalogMeta'],
  options?: FetchLayerLegendOptions,
): Promise<ArcGISLayerLegend | null> {
  if (!meta) return null;
  const targetLayerId = meta.isMultiLayerService
    ? (typeof meta.layerIdInService === 'number' && Number.isFinite(meta.layerIdInService)
      ? meta.layerIdInService
      : 0)
    : 0;
  const serviceRootUrl = buildServiceRootUrl(meta);

  // Mosaic variable rows: the service legend and stats describe the mosaic's first
  // item (Bio01), so build the ramp from this variable's own range instead.
  if (meta.hasImageServer && meta.mosaicTag) {
    const range = await fetchMosaicVariableRange({ url: serviceRootUrl, tag: meta.mosaicTag });
    if (!range) return null;
    return buildContinuousRampLegend({
      layerId: 0,
      layerName: meta.mosaicLabel ?? meta.mosaicTag,
      rampTitle: meta.mosaicLabel ?? meta.mosaicTag,
      min: range.min,
      max: range.max,
      unit: meta.mosaicUnits,
    });
  }

  // Strategy 0: Non-mosaic ImageServer — prefer the portal-item drawingInfo
  // renderer so the legend matches the symbology set in the management app
  // (and applied to the map by applyServiceItemRenderer). Falls through to the
  // service /legend endpoint when the item has no custom renderer.
  if (meta.hasImageServer) {
    try {
      const imageServerUrl = serviceRootUrl.replace(/\/+$/, '');
      const itemRenderer = await fetchServiceItemRenderer(imageServerUrl);
      if (itemRenderer) {
        // Use the short service name from the URL (…/<ServiceName>/ImageServer),
        // NOT meta.description, which can be a long paragraph.
        const serviceName = imageServerUrl.split('/').slice(-2, -1)[0] || 'Layer';
        const itemLegend = buildLegendFromItemRenderer(
          itemRenderer,
          targetLayerId,
          serviceName.replace(/_/g, ' '),
          imageServerUrl,
        );
        if (itemLegend && itemLegend.items.length > 0) return itemLegend;
      }
    } catch {
      // Fall through to the standard strategies.
    }
  }

  // Strategy 1: Try /legend endpoint at the service root.
  // Tiled ImageServers (TilesOnly) often return Invalid URL here — fall through.
  try {
    const legendUrl = `${serviceRootUrl}/legend?f=json`;
    const legendJson = await fetchArcGisJson(legendUrl, 'Legend fetch failed');
    const parsedLayers = parseLegendEndpointLayers(legendJson, `${serviceRootUrl}/legend`);
    if (parsedLayers.length > 0) {
      const matched = parsedLayers.find(layer => layer.layerId === targetLayerId) ?? parsedLayers[0];
      if (matched.items.length > 0) return matched;
    }
  } catch {
    // Fall through to renderer / imagery metadata parsing.
  }

  // Strategy 2: Fallback to layer metadata renderer (FeatureServer / MapServer).
  if (meta.hasFeatureServer || meta.hasMapServer) {
    const initialLayerResourceUrl = buildServiceUrl(meta).replace(/\/+$/, '');
    let resolvedLayerResourceUrl = initialLayerResourceUrl;
    const layerJson = await runWithFeatureLayerFallback(initialLayerResourceUrl, async (resolvedUrl) => {
      resolvedLayerResourceUrl = resolvedUrl.replace(/\/+$/, '');
      const layerUrl = `${resolvedLayerResourceUrl}?f=json`;
      return fetchArcGisJson(layerUrl, 'Layer metadata fetch failed');
    });
    const rendererLegend = parseRendererLegend(layerJson, targetLayerId, resolvedLayerResourceUrl);
    if (rendererLegend) return rendererLegend;
  }

  // Strategy 3: ImageServer continuous ramp from multidimensional stats or service min/max.
  if (meta.hasImageServer) {
    const imageryLegend = await buildImageServerLegend(meta, options?.variableName);
    if (imageryLegend) return imageryLegend;
  }

  return null;
}

function formatRampNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs !== 0 && (abs < 0.01 || abs >= 1000)) return value.toExponential(2);
  return value.toLocaleString(undefined, { maximumFractionDigits: 3 });
}

/** Ordered RGBA stops from a Web-Map colorRamp (algorithmic or multipart). */
function extractRampStops(colorRamp: unknown): number[][] {
  if (!isObject(colorRamp)) return [];
  if (colorRamp.type === 'algorithmic') {
    return [colorRamp.fromColor, colorRamp.toColor].filter(
      (c): c is number[] => Array.isArray(c),
    );
  }
  if (colorRamp.type === 'multipart' && Array.isArray(colorRamp.colorRamps)) {
    const ramps = colorRamp.colorRamps.filter(isObject);
    const stops: number[][] = [];
    if (ramps.length && Array.isArray(ramps[0].fromColor)) stops.push(ramps[0].fromColor as number[]);
    for (const seg of ramps) if (Array.isArray(seg.toColor)) stops.push(seg.toColor as number[]);
    return stops;
  }
  return [];
}

function rampCssFromStops(stops: number[][]): string | undefined {
  if (stops.length < 2) return undefined;
  const parts = stops.map((c, i) => {
    const pct = Math.round((i / (stops.length - 1)) * 100);
    return `${toCssRgba(c) ?? 'rgba(0,0,0,1)'} ${pct}%`;
  });
  return `linear-gradient(to right, ${parts.join(', ')})`;
}

function stretchRangeFromRenderer(r: Record<string, unknown>): { min: number; max: number } | undefined {
  const stats = (Array.isArray(r.statistics) ? r.statistics[0] : undefined)
    ?? (Array.isArray(r.customStatistics) ? r.customStatistics[0] : undefined);
  if (Array.isArray(stats) && typeof stats[0] === 'number' && typeof stats[1] === 'number' && stats[1] > stats[0]) {
    return { min: stats[0], max: stats[1] };
  }
  if (typeof r.min === 'number' && typeof r.max === 'number' && r.max > r.min) {
    return { min: r.min, max: r.max };
  }
  return undefined;
}

/**
 * Build a legend from a service's portal-item drawingInfo renderer so the legend
 * matches what the map draws (set via the management app's Symbology editor).
 * Supports rasterStretch (continuous ramp), classBreaks, and uniqueValue.
 */
function buildLegendFromItemRenderer(
  renderer: Record<string, unknown>,
  layerId: number,
  layerName: string,
  layerBaseUrl: string,
): ArcGISLayerLegend | null {
  const type = typeof renderer.type === 'string' ? renderer.type : '';

  if (type === 'rasterStretch' || type === 'raster-stretch') {
    const stops = extractRampStops(renderer.colorRamp);
    const gradientCss = rampCssFromStops(stops);
    const range = stretchRangeFromRenderer(renderer);
    if (!gradientCss || !range) return null;
    return {
      layerId,
      layerName,
      rendererType: 'continuous',
      rampTitle: layerName,
      gradientCss,
      rampLowLabel: formatRampNumber(range.min),
      rampHighLabel: formatRampNumber(range.max),
      items: [{
        label: layerName,
        minValue: range.min,
        maxValue: range.max,
        swatchColor: toCssRgba(stops[Math.floor(stops.length / 2)]),
      }],
    };
  }

  if (type === 'classBreaks' || type === 'class-breaks') {
    const infos = Array.isArray(renderer.classBreakInfos) ? renderer.classBreakInfos : [];
    const items: ArcGISLegendItem[] = infos
      .map((info): ArcGISLegendItem | null => {
        if (!isObject(info)) return null;
        const label = typeof info.label === 'string' ? info.label.trim() : '';
        const visual = deriveSymbolLegendVisual(info.symbol);
        return {
          label: label || 'Class',
          minValue: typeof info.classMinValue === 'number' ? info.classMinValue : undefined,
          maxValue: typeof info.classMaxValue === 'number' ? info.classMaxValue : undefined,
          ...visual,
        };
      })
      .filter((item): item is ArcGISLegendItem => !!item);
    if (items.length === 0) return null;
    return { layerId, layerName, rendererType: 'classBreaks', items };
  }

  if (type === 'uniqueValue' || type === 'unique-value') {
    const infos = Array.isArray(renderer.uniqueValueInfos) ? renderer.uniqueValueInfos : [];
    const filterField = typeof renderer.field1 === 'string' && renderer.field1.trim()
      ? renderer.field1
      : (typeof renderer.field === 'string' && renderer.field.trim() ? renderer.field : undefined);
    const items: ArcGISLegendItem[] = infos
      .map((entry): ArcGISLegendItem | null => {
        if (!isObject(entry)) return null;
        const label = typeof entry.label === 'string' ? entry.label.trim() : '';
        const value = typeof entry.value === 'string' || typeof entry.value === 'number'
          ? entry.value
          : undefined;
        const visual = deriveSymbolLegendVisual(entry.symbol);
        return {
          label: label || (value !== undefined ? String(value) : 'Legend item'),
          value,
          ...visual,
          imageUrl: resolveArcGisAssetUrl(visual.imageUrl, layerBaseUrl),
        };
      })
      .filter((item): item is ArcGISLegendItem => !!item);
    if (items.length === 0) return null;
    return { layerId, layerName, rendererType: 'uniqueValue', filterField, items };
  }

  return null;
}

function buildContinuousRampLegend(options: {
  layerId: number;
  layerName: string;
  rampTitle: string;
  min: number;
  max: number;
  unit?: string;
}): ArcGISLayerLegend {
  const unitSuffix = options.unit?.trim() ? ` ${options.unit.trim()}` : '';
  return {
    layerId: options.layerId,
    layerName: options.layerName,
    rendererType: 'continuous',
    rampTitle: options.rampTitle,
    gradientCss: 'linear-gradient(to right, #440154, #31688e, #35b779, #fde725)',
    rampLowLabel: `${formatRampNumber(options.min)}${unitSuffix}`,
    rampHighLabel: `${formatRampNumber(options.max)}${unitSuffix}`,
    items: [{
      label: options.rampTitle,
      minValue: options.min,
      maxValue: options.max,
      swatchColor: '#35b779',
    }],
  };
}

function parseMultidimensionalInfoPayload(payload: Record<string, unknown>): ImageServerMultidimensionalInfo | null {
  const root = isObject(payload.multidimensionalInfo) ? payload.multidimensionalInfo : payload;
  const rawVariables = Array.isArray(root.variables) ? root.variables : [];
  const variables: ImageServerVariable[] = [];

  for (const rawVariable of rawVariables) {
    if (!isObject(rawVariable)) continue;
    const name = typeof rawVariable.name === 'string' ? rawVariable.name.trim() : '';
    if (!name) continue;

    const stats = Array.isArray(rawVariable.statistics) ? rawVariable.statistics[0] : null;
    const min = isObject(stats) && typeof stats.min === 'number' ? stats.min : undefined;
    const max = isObject(stats) && typeof stats.max === 'number' ? stats.max : undefined;

    const dimensions: ImageServerDimension[] = [];
    const rawDimensions = Array.isArray(rawVariable.dimensions) ? rawVariable.dimensions : [];
    for (const rawDimension of rawDimensions) {
      if (!isObject(rawDimension)) continue;
      const dimName = typeof rawDimension.name === 'string' ? rawDimension.name.trim() : '';
      if (!dimName) continue;
      const values = Array.isArray(rawDimension.values)
        ? rawDimension.values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
        : [];
      if (values.length === 0) continue;
      dimensions.push({
        name: dimName,
        description: typeof rawDimension.description === 'string' ? rawDimension.description : undefined,
        values,
        intervalUnit: typeof rawDimension.intervalUnit === 'string' ? rawDimension.intervalUnit : undefined,
      });
    }

    variables.push({
      name,
      description: typeof rawVariable.description === 'string' ? rawVariable.description : undefined,
      unit: typeof rawVariable.unit === 'string' ? rawVariable.unit : undefined,
      min,
      max,
      dimensions,
    });
  }

  return variables.length > 0 ? { variables } : null;
}

/** Fetch multidimensional variables/dimensions for an ImageServer. */
export async function fetchImageServerMultidimensionalInfo(
  meta: CatalogLayer['catalogMeta'],
): Promise<ImageServerMultidimensionalInfo | null> {
  if (!meta?.hasImageServer) return null;
  const serviceRootUrl = buildServiceRootUrl(meta).replace(/\/+$/, '');
  try {
    const payload = await fetchArcGisJson(
      `${serviceRootUrl}/multidimensionalInfo?f=json`,
      'Multidimensional info fetch failed',
    );
    return parseMultidimensionalInfoPayload(payload);
  } catch {
    return null;
  }
}

async function buildImageServerLegend(
  meta: NonNullable<CatalogLayer['catalogMeta']>,
  preferredVariableName?: string,
): Promise<ArcGISLayerLegend | null> {
  const serviceRootUrl = buildServiceRootUrl(meta).replace(/\/+$/, '');
  const layerName = meta.servicePath.split('/').filter(Boolean).pop() || 'Imagery';

  const multidimensional = await fetchImageServerMultidimensionalInfo(meta);
  if (multidimensional) {
    const variable = multidimensional.variables.find((entry) => entry.name === preferredVariableName)
      ?? multidimensional.variables[0];
    if (
      variable
      && typeof variable.min === 'number'
      && typeof variable.max === 'number'
      && Number.isFinite(variable.min)
      && Number.isFinite(variable.max)
    ) {
      return buildContinuousRampLegend({
        layerId: 0,
        layerName,
        rampTitle: variable.description?.trim() || variable.name,
        min: variable.min,
        max: variable.max,
        unit: variable.unit,
      });
    }
  }

  try {
    const serviceJson = await fetchArcGisJson(`${serviceRootUrl}?f=json`, 'ImageServer metadata fetch failed');
    const minValues = Array.isArray(serviceJson.minValues) ? serviceJson.minValues : [];
    const maxValues = Array.isArray(serviceJson.maxValues) ? serviceJson.maxValues : [];
    const min = typeof minValues[0] === 'number' ? minValues[0] : undefined;
    const max = typeof maxValues[0] === 'number' ? maxValues[0] : undefined;
    if (
      typeof min === 'number'
      && typeof max === 'number'
      && Number.isFinite(min)
      && Number.isFinite(max)
    ) {
      const units = typeof serviceJson.units === 'string' ? serviceJson.units : undefined;
      return buildContinuousRampLegend({
        layerId: 0,
        layerName: typeof serviceJson.name === 'string' && serviceJson.name.trim()
          ? serviceJson.name.trim()
          : layerName,
        rampTitle: 'Value',
        min,
        max,
        unit: units,
      });
    }
  } catch {
    // No usable imagery legend metadata.
  }

  return null;
}

/** Fetch best-available service description from ArcGIS metadata endpoints. */
export async function fetchServiceDescription(meta: CatalogLayer['catalogMeta']): Promise<string | null> {
  if (!meta) return null;

  // Prefer ArcGIS item metadata (Hub summary/description), then service/layer metadata.
  try {
    const serviceRootUrl = buildServiceRootUrl(meta);
    const serviceJson = await fetchArcGisJson(`${serviceRootUrl.replace(/\/+$/, '')}?f=json`, 'Service metadata fetch failed');
    const serviceItemId = typeof serviceJson.serviceItemId === 'string' ? serviceJson.serviceItemId.trim() : '';
    if (serviceItemId) {
      const itemDescription = await fetchArcGisItemDescription(serviceRootUrl, serviceItemId);
      if (itemDescription) return itemDescription;
    }

    const serviceDescription = prepareArcGisHtml(serviceJson.serviceDescription)
      ?? normalizeArcGisDescription(serviceJson.description);
    if (serviceDescription) return serviceDescription;
  } catch {
    // Fall through to layer-level metadata.
  }

  try {
    const layerUrl = buildServiceUrl(meta);
    const layerJson = await fetchArcGisJson(`${layerUrl.replace(/\/+$/, '')}?f=json`, 'Layer metadata fetch failed');
    return prepareArcGisHtml(layerJson.description);
  } catch {
    return null;
  }
}

/** Fetch layer schema (fields, extent, geometry type) */
export async function fetchLayerSchema(url: string): Promise<LayerSchema> {
  const json = await runWithFeatureLayerFallback(url, async (resolvedUrl) => {
    const endpoint = `${resolvedUrl}?f=json`;
    return fetchArcGisJson(endpoint, 'Schema fetch failed');
  });

  const rawFields = json.fields;
  if (rawFields !== undefined && !Array.isArray(rawFields)) {
    throw new Error('Schema fetch failed: malformed fields list');
  }

  const fields = (rawFields ?? []).filter(isObject);
  const geometryType = typeof json.geometryType === 'string' ? json.geometryType : undefined;
  const extent = isObject(json.extent) ? json.extent : undefined;
  const description = typeof json.description === 'string' ? json.description : undefined;
  const copyrightText = typeof json.copyrightText === 'string' ? json.copyrightText : undefined;

  return { fields, geometryType, extent, description, copyrightText };
}

/** Query features with WHERE clause */
export async function queryFeatures(
  url: string,
  where: string,
  options?: {
    outFields?: string[];
    returnGeometry?: boolean;
    returnCountOnly?: boolean;
  },
): Promise<FeatureQueryResult> {
  const safeWhere = where.trim() || '1=1';
  const params = new URLSearchParams({
    where: safeWhere,
    outFields: options?.outFields?.join(',') ?? '*',
    returnGeometry: String(options?.returnGeometry ?? true),
    returnCountOnly: String(options?.returnCountOnly ?? false),
    f: 'json',
  });

  const json = await runWithFeatureLayerFallback(url, async (resolvedUrl) => {
    const endpoint = `${resolvedUrl}/query?${params.toString()}`;
    return fetchArcGisJson(endpoint, 'Query failed');
  });

  const rawFeatures = json.features;
  if (rawFeatures !== undefined && !Array.isArray(rawFeatures)) {
    throw new Error('Query failed: malformed features payload');
  }

  const features = (rawFeatures ?? []).filter(isObject);
  const countFromResponse = typeof json.count === 'number' ? json.count : undefined;

  return {
    features,
    count: countFromResponse ?? features.length,
  };
}

/** Validate WHERE clause by running count-only query */
export async function validateWhereClause(
  url: string,
  where: string,
): Promise<{ valid: boolean; count?: number; error?: string }> {
  try {
    const result = await queryFeatures(url, where, { returnCountOnly: true, returnGeometry: false });
    return { valid: true, count: result.count };
  } catch (error) {
    return {
      valid: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}
