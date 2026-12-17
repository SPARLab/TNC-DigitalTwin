// ============================================================================
// useCatalogRegistry — Fetches the Data Catalog FeatureServer on mount and
// builds the dynamic Category / CatalogLayer tree that powers the sidebar.
//
// Data Catalog service:
//   Table 0: Categories (id, name, parent_id, display_order, icon)
//   Table 1: Datasets  (id, service_name, display_title, server_base_url, …)
//   Table 2: Dataset Categories (junction: dataset_id ↔ category_id)
//   Table 3: Layers    (sublayer metadata cached per dataset)
//   Table 5: Flags     (unresolved health/sharing flags; hides dataset without mutating is_visible)
//
// After fetching, the hook:
//   1. Builds a hierarchical category tree (parents → subcategories)
//   2. Maps datasets → CatalogLayer with data source detection
//   3. Injects "synthetic" external layers (iNaturalist etc.)
//   4. Returns { categories, layerMap, loading, error }
// ============================================================================

import { useState, useEffect } from 'react';
import type { Category, CatalogLayer, DataSource } from '../types';
import { CATEGORY_DISPLAY_NAME_OVERRIDE, CATEGORY_ICON_MAP, EXTERNAL_LAYERS } from '../data/layerRegistry';
import { CATALOG_FORMAT_TAGS, dataSourceFromCatalogTag } from '../utils/catalogFormatTags';
import {
  expandDendraFormatChildren,
  fetchRecentActiveMeasureFields,
  findDendraLatestChild,
  findDendraLocationsChild,
  measureFieldsFromLatestMeta,
} from '../utils/dendraCatalogExpand';
import { expandMosaicVariableChildren, isImageryMosaicCatalogTag } from '../utils/mosaicCatalogExpand';

const BASE =
  'https://dangermondpreserve-spatial.com/server/rest/services/Dangermond_Preserve_Data_Catalog/FeatureServer';

// ── Raw row types ────────────────────────────────────────────────────────────

interface RawCategory {
  id: number;
  name: string;
  description: string | null;
  icon: string | null;
  parent_id: number | null;
  display_order: number;
}

interface RawDataset {
  id: number;
  server_base_url: string | null;
  service_path: string | null;
  service_name: string | null;
  has_feature_server: number;
  has_map_server: number;
  has_image_server: number;
  display_title: string | null;
  description: string | null;
  thumbnail_url: string | null;
  layer_id: number | null;
  display_order: number;
  is_visible: number;
  is_default_on: number;
  catalog_tag: string | null;
  live_tag: string | null;
}

interface RawJunction {
  id: number;
  dataset_id: number;
  category_id: number;
}

interface RawServiceLayerRow {
  id: number;
  dataset_id: number;
  layer_id: number | null;
  layer_name: string | null;
  is_table: number | null;
  is_visible: number | null;
  display_order: number | null;
}

interface RawDatasetFlag {
  id: number;
  dataset_id: number;
}

interface ArcGISServiceLayer {
  id: number;
  name: string;
}

const SERVICE_DISCOVERY_TIMEOUT_MS = 3000;
const SERVICE_DISCOVERY_RETRY_TIMEOUT_MS = 5000;
const BLOCKING_DISCOVERY_HOST_ALLOWLIST = ['dangermondpreserve-spatial.com'];

// ── Hook return type ─────────────────────────────────────────────────────────

export interface CatalogRegistryState {
  categories: Category[];
  layerMap: Map<string, CatalogLayer>;
  loading: boolean;
  error: string | null;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** Query a FeatureServer table and return all feature attributes. */
async function queryTable<T>(tableId: number): Promise<T[]> {
  const url = `${BASE}/${tableId}/query?where=1=1&outFields=*&f=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Catalog table ${tableId}: HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`Catalog table ${tableId}: ${json.error.message}`);
  return (json.features ?? []).map((f: { attributes: T }) => f.attributes);
}

/** Convert a catalog dataset ID to a stable layer ID string. */
function toLayerId(datasetId: number): string {
  return `dataset-${datasetId}`;
}

/**
 * The catalog stores unset tags as empty strings for some rows and nulls for
 * others, so blanks are normalized away before anything switches on them.
 */
export function normalizeTag(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function tagsFor(d: RawDataset): { catalogTag?: string; liveTag?: string } {
  return {
    catalogTag: normalizeTag(d.catalog_tag),
    liveTag: normalizeTag(d.live_tag),
  };
}

/** Convert a service key to a stable service layer ID string. */
function toServiceLayerId(serviceDatasetId: number): string {
  return `service-${serviceDatasetId}`;
}

/** Build stable key used to group datasets by underlying service endpoint. */
function serviceKeyForDataset(d: RawDataset): string | null {
  if (!d.server_base_url || !d.service_path) return null;
  return `${d.server_base_url}/${d.service_path}`;
}

/** Group datasets by service endpoint for multi-layer service detection. */
function detectMultiLayerServices(datasets: RawDataset[]): Map<string, RawDataset[]> {
  const serviceGroups = new Map<string, RawDataset[]>();
  for (const d of datasets) {
    const serviceKey = serviceKeyForDataset(d);
    if (!serviceKey) continue;
    const group = serviceGroups.get(serviceKey) ?? [];
    group.push(d);
    serviceGroups.set(serviceKey, group);
  }
  return serviceGroups;
}

function sanitizeArcGisBaseUrl(serverBaseUrl: string): string {
  const trimmed = serverBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /\/rest\/services$/i.test(trimmed) ? trimmed : `${trimmed}/rest/services`;
}

function buildFeatureServiceMetadataUrl(d: RawDataset): string | null {
  if (!d.server_base_url || !d.service_path) return null;
  const base = sanitizeArcGisBaseUrl(d.server_base_url);
  const path = d.service_path.trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!base || !path) return null;
  return `${base}/${path}/FeatureServer?f=json`;
}

async function fetchLatestMeasureFields(
  d: RawDataset,
  layers: ArcGISServiceLayer[],
): Promise<string[]> {
  const latest = layers.find((layer) => /latest/i.test(layer.name ?? ''));
  if (!latest) return [];
  const base = sanitizeArcGisBaseUrl(d.server_base_url ?? '');
  const path = (d.service_path ?? '').trim().replace(/^\/+/, '').replace(/\/+$/, '');
  if (!base || !path) return [];
  try {
    const res = await fetch(`${base}/${path}/FeatureServer/${latest.id}?f=json`);
    if (!res.ok) return [];
    const json = await res.json();
    if (json?.error) return [];
    return measureFieldsFromLatestMeta(json);
  } catch {
    return [];
  }
}

/** Wire siblingLayers, or expand dendra_format into Stations + measure rows. */
function finalizeServiceChildren(
  parentId: string,
  children: CatalogLayer[],
  options: {
    catalogTag?: string;
    measureFields?: string[];
    activeMeasureFields?: Set<string> | null;
  },
): CatalogLayer[] {
  const shouldExpand =
    options.catalogTag === CATALOG_FORMAT_TAGS.dendra
    && children.some((child) => child.dataSource === 'dendra');

  if (shouldExpand) {
    const locations = findDendraLocationsChild(children);
    const latest = findDendraLatestChild(children);
    if (locations && latest) {
      return expandDendraFormatChildren({
        parentId,
        locations,
        latest,
        measureFields: options.measureFields ?? [],
        activeMeasureFields: options.activeMeasureFields ?? null,
      });
    }
  }

  for (const child of children) {
    if (!child.catalogMeta) continue;
    child.catalogMeta.siblingLayers = children.filter((sibling) => sibling.id !== child.id);
  }
  return children;
}

function shouldRunBlockingDiscovery(d: RawDataset): boolean {
  const base = d.server_base_url?.trim();
  if (!base) return false;

  try {
    const host = new URL(base).hostname.toLowerCase();
    return BLOCKING_DISCOVERY_HOST_ALLOWLIST.some((allowedHost) => {
      const allowed = allowedHost.toLowerCase();
      return host === allowed || host.endsWith(`.${allowed}`);
    });
  } catch {
    return false;
  }
}

async function fetchFeatureServiceLayersWithTimeout(
  metadataUrl: string,
  timeoutMs: number,
): Promise<{ layers: ArcGISServiceLayer[]; timedOut: boolean }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetch(metadataUrl, { signal: controller.signal });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { layers: [], timedOut: true };
    }
    console.warn('[CatalogRegistry] Feature service discovery failed (network):', error);
    return { layers: [], timedOut: false };
  } finally {
    clearTimeout(timeoutId);
  }

  if (!res.ok) {
    console.warn(`[CatalogRegistry] Feature service discovery failed: HTTP ${res.status}`);
    return { layers: [], timedOut: false };
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch (error) {
    console.warn('[CatalogRegistry] Feature service discovery failed (malformed JSON):', error);
    return { layers: [], timedOut: false };
  }

  if (!json || typeof json !== 'object') return { layers: [], timedOut: false };
  const layers = (json as { layers?: unknown }).layers;
  if (!Array.isArray(layers)) return { layers: [], timedOut: false };

  return {
    layers: layers
      .map((layer): ArcGISServiceLayer | null => {
        if (!layer || typeof layer !== 'object') return null;
        const id = (layer as { id?: unknown }).id;
        const name = (layer as { name?: unknown }).name;
        if (typeof id !== 'number' || !Number.isFinite(id)) return null;
        return {
          id,
          name: typeof name === 'string' && name.trim() ? name.trim() : `Layer ${id}`,
        };
      })
      .filter((layer): layer is ArcGISServiceLayer => !!layer)
      .sort((a, b) => a.id - b.id),
    timedOut: false,
  };
}

async function fetchFeatureServiceLayers(d: RawDataset): Promise<ArcGISServiceLayer[]> {
  const metadataUrl = buildFeatureServiceMetadataUrl(d);
  if (!metadataUrl) return [];

  const firstAttempt = await fetchFeatureServiceLayersWithTimeout(metadataUrl, SERVICE_DISCOVERY_TIMEOUT_MS);
  if (firstAttempt.layers.length > 0 || !firstAttempt.timedOut) {
    return firstAttempt.layers;
  }

  if (import.meta.env.DEV) {
    console.info('[CatalogRegistry] Retrying timed out feature service discovery once:', metadataUrl);
  }
  const retryAttempt = await fetchFeatureServiceLayersWithTimeout(metadataUrl, SERVICE_DISCOVERY_RETRY_TIMEOUT_MS);
  return retryAttempt.layers;
}

function buildCatalogServiceLayerMap(rawLayers: RawServiceLayerRow[]): Map<number, ArcGISServiceLayer[]> {
  const byDatasetId = new Map<number, ArcGISServiceLayer[]>();

  for (const row of rawLayers) {
    if (row.is_visible === 0) continue;
    if (row.is_table === 1) continue;
    if (typeof row.dataset_id !== 'number' || !Number.isFinite(row.dataset_id)) continue;
    if (typeof row.layer_id !== 'number' || !Number.isFinite(row.layer_id)) continue;

    const layers = byDatasetId.get(row.dataset_id) ?? [];
    layers.push({
      id: row.layer_id,
      name: row.layer_name?.trim() || `Layer ${row.layer_id}`,
    });
    byDatasetId.set(row.dataset_id, layers);
  }

  for (const [datasetId, layers] of byDatasetId) {
    layers.sort((a, b) => a.id - b.id);
    const deduped: ArcGISServiceLayer[] = [];
    const seen = new Set<number>();
    for (const layer of layers) {
      if (seen.has(layer.id)) continue;
      seen.add(layer.id);
      deduped.push(layer);
    }
    byDatasetId.set(datasetId, deduped);
  }

  return byDatasetId;
}

/** Count catalog table rows (is_table=1) per dataset for sidebar service summaries. */
function buildCatalogServiceTableCountMap(rawLayers: RawServiceLayerRow[]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const row of rawLayers) {
    if (row.is_visible === 0) continue;
    if (row.is_table !== 1) continue;
    if (typeof row.dataset_id !== 'number' || !Number.isFinite(row.dataset_id)) continue;
    counts.set(row.dataset_id, (counts.get(row.dataset_id) ?? 0) + 1);
  }
  return counts;
}

function logServiceDiscoveryResults(
  candidates: RawDataset[],
  catalogLayersByDatasetId: Map<number, ArcGISServiceLayer[]>,
  discoveredLayersByServiceKey: Map<string, ArcGISServiceLayer[]>,
): void {
  if (!import.meta.env.DEV) return;

  const seenServiceKeys = new Set<string>();
  let multi = 0;
  let single = 0;
  let unreadable = 0;

  for (const d of candidates) {
    const serviceKey = serviceKeyForDataset(d);
    if (!serviceKey || seenServiceKeys.has(serviceKey)) continue;
    seenServiceKeys.add(serviceKey);

    const discoveredLayers = catalogLayersByDatasetId.get(d.id) ?? discoveredLayersByServiceKey.get(serviceKey) ?? [];
    if (discoveredLayers.length > 1) {
      multi += 1;
      continue;
    }
    if (discoveredLayers.length === 1) {
      single += 1;
      continue;
    }
    unreadable += 1;
  }

  console.info(
    `[CatalogRegistry] Service discovery classification: multi=${multi}, single=${single}, unreadable=${unreadable}`,
  );
}

/**
 * Resolve which custom visualization adapter a catalog dataset should use.
 * Prefer Datasets.catalog_tag; fall back to a short allowlist of known IDs
 * that still need tagging in the catalog.
 */
function detectDataSource(d: RawDataset): DataSource {
  const fromTag = dataSourceFromCatalogTag(d.catalog_tag);
  if (fromTag) return fromTag;

  // Temporary ID fallbacks until these rows get catalog_tag values:
  //   184 → dendra_format, 193 → drone_format, 215 → gbif_format
  if (d.id === 184) return 'dendra';
  if (d.id === 193) return 'drone';
  if (d.id === 215 || d.id === 178) return 'gbif';
  if (d.id === 216) return 'dataone';

  return 'tnc-arcgis';
}

/** Pick an icon for a dataset based on its data source. */
function datasetIcon(ds: DataSource): string {
  switch (ds) {
    case 'dendra': return 'Thermometer';
    case 'motus': return 'Radio';
    case 'inaturalist': return 'Leaf';
    case 'animl': return 'Camera';
    case 'phenocam': return 'Camera';
    case 'dataone': return 'BookOpen';
    case 'drone': return 'Plane';
    case 'gbif': return 'Globe';
    default: return 'Map';
  }
}

// ── Hook ─────────────────────────────────────────────────────────────────────

export function useCatalogRegistry(): CatalogRegistryState {
  const [state, setState] = useState<CatalogRegistryState>({
    categories: [],
    layerMap: new Map(),
    loading: true,
    error: null,
  });

  useEffect(() => {
    let cancelled = false;
    const maxAttempts = 3;

    async function load() {
        // Fetch catalog tables in parallel; Layers (3) and Flags (5) degrade gracefully.
        const [rawCats, rawDatasets, rawJunctions, rawServiceLayers, rawFlags] = await Promise.all([
          queryTable<RawCategory>(0),
          queryTable<RawDataset>(1),
          queryTable<RawJunction>(2),
          queryTable<RawServiceLayerRow>(3).catch((error) => {
            console.warn('[CatalogRegistry] Layers table (3) unavailable; falling back to service metadata discovery only.', error);
            return [] as RawServiceLayerRow[];
          }),
          queryTable<RawDatasetFlag>(5).catch((error) => {
            console.warn('[CatalogRegistry] Flags table (5) unavailable; showing unflagged visibility only.', error);
            return [] as RawDatasetFlag[];
          }),
        ]);

        if (cancelled) return;

        // Unresolved flags hide datasets in the Twin without mutating is_visible.
        const flaggedDatasetIds = new Set<number>();
        for (const f of rawFlags) {
          if (typeof f.dataset_id === 'number' && Number.isFinite(f.dataset_id)) {
            flaggedDatasetIds.add(f.dataset_id);
          }
        }
        const isDatasetVisible = (d: RawDataset): boolean =>
          d.is_visible !== 0 && !flaggedDatasetIds.has(d.id);

        // ── Build junction lookup: categoryId → datasetIds ───────────────
        const catToDatasets = new Map<number, number[]>();
        for (const j of rawJunctions) {
          const arr = catToDatasets.get(j.category_id) ?? [];
          arr.push(j.dataset_id);
          catToDatasets.set(j.category_id, arr);
        }

        // ── Build dataset lookup ─────────────────────────────────────────
        const datasetById = new Map<number, RawDataset>();
        for (const d of rawDatasets) datasetById.set(d.id, d);
        const serviceGroups = detectMultiLayerServices(rawDatasets);
        const catalogLayersByDatasetId = buildCatalogServiceLayerMap(rawServiceLayers);
        const catalogTableCountByDatasetId = buildCatalogServiceTableCountMap(rawServiceLayers);

        // Discover ArcGIS sublayers when catalog rows represent only a service
        // container (single row + missing layer_id). This keeps large services
        // like Coastal_and_Marine usable without requiring immediate catalog backfill.
        // Also runs for catalog-tagged multi-layer sources (dendra_format, motus_format).
        const serviceDiscoveryCandidates = rawDatasets.filter((d) => {
          if (!isDatasetVisible(d)) return false;
          const ds = detectDataSource(d);
          if (ds !== 'tnc-arcgis' && ds !== 'dendra' && ds !== 'motus') return false;
          if (d.has_feature_server !== 1) return false;
          const serviceKey = serviceKeyForDataset(d);
          if (!serviceKey) return false;
          const grouped = serviceGroups.get(serviceKey) ?? [];
          // Discover all single-row FeatureServer services, even when layer_id
          // is populated. Some true multi-layer services (e.g. Coastal_and_Marine)
          // are represented in catalog as one row with a non-zero layer_id.
          return grouped.length === 1;
        });

        const prioritizedDiscoveryCandidates = serviceDiscoveryCandidates
          .sort((a, b) => {
            const aText = `${a.service_name ?? ''} ${a.service_path ?? ''}`.toLowerCase();
            const bText = `${b.service_name ?? ''} ${b.service_path ?? ''}`.toLowerCase();
            const aPriority = /(coastal|marine)/.test(aText) ? 0 : /data/.test(aText) ? 1 : 2;
            const bPriority = /(coastal|marine)/.test(bText) ? 0 : /data/.test(bText) ? 1 : 2;
            if (aPriority !== bPriority) return aPriority - bPriority;
            return a.display_order - b.display_order;
          });

        const unresolvedDiscoveryCandidates = prioritizedDiscoveryCandidates.filter(
          (d) =>
            (catalogLayersByDatasetId.get(d.id)?.length ?? 0) === 0
            && shouldRunBlockingDiscovery(d),
        );
        const discoveredLayersByServiceKey = new Map<string, ArcGISServiceLayer[]>();
        await Promise.all(
          unresolvedDiscoveryCandidates.map(async (d) => {
            const serviceKey = serviceKeyForDataset(d);
            if (!serviceKey || discoveredLayersByServiceKey.has(serviceKey)) return;
            const layers = await fetchFeatureServiceLayers(d);
            discoveredLayersByServiceKey.set(serviceKey, layers);
          }),
        );
        logServiceDiscoveryResults(
          prioritizedDiscoveryCandidates,
          catalogLayersByDatasetId,
          discoveredLayersByServiceKey,
        );

        // Prefetch Latest measure columns for dendra_format services so the
        // sidebar can list Stations + one row per datastream.
        const measureFieldsByServiceKey = new Map<string, string[]>();
        const activeMeasureFieldsByServiceKey = new Map<string, Set<string> | null>();
        const measureFieldJobs: Array<{ serviceKey: string; dataset: RawDataset; layers: ArcGISServiceLayer[] }> = [];
        for (const d of rawDatasets) {
          if (!isDatasetVisible(d)) continue;
          if (detectDataSource(d) !== 'dendra') continue;
          if (tagsFor(d).catalogTag !== CATALOG_FORMAT_TAGS.dendra) continue;
          const serviceKey = serviceKeyForDataset(d);
          if (!serviceKey || measureFieldsByServiceKey.has(serviceKey)) continue;

          const grouped = (serviceGroups.get(serviceKey) ?? []).filter(isDatasetVisible);
          const fromCatalog = catalogLayersByDatasetId.get(d.id) ?? [];
          const fromDiscovery = discoveredLayersByServiceKey.get(serviceKey) ?? [];
          let layers = fromCatalog.length >= 2
            ? fromCatalog
            : fromDiscovery.length >= 2
              ? fromDiscovery
              : grouped
                .filter((row) => row.layer_id != null)
                .map((row) => ({
                  id: row.layer_id as number,
                  name: row.display_title || row.service_name || `Layer ${row.layer_id}`,
                }));
          if (layers.length < 2) continue;

          measureFieldsByServiceKey.set(serviceKey, []);
          activeMeasureFieldsByServiceKey.set(serviceKey, null);
          measureFieldJobs.push({ serviceKey, dataset: d, layers });
        }
        await Promise.all(measureFieldJobs.map(async (job) => {
          const fields = await fetchLatestMeasureFields(job.dataset, job.layers);
          measureFieldsByServiceKey.set(job.serviceKey, fields);
          const latest = job.layers.find((layer) => /latest/i.test(layer.name ?? ''));
          const featureServerUrl = buildFeatureServiceMetadataUrl(job.dataset)?.replace(/\?f=json$/i, '');
          if (!latest || !featureServerUrl || fields.length === 0) {
            activeMeasureFieldsByServiceKey.set(job.serviceKey, null);
            return;
          }
          try {
            const active = await fetchRecentActiveMeasureFields(featureServerUrl, latest.id, fields);
            activeMeasureFieldsByServiceKey.set(job.serviceKey, active);
          } catch (err) {
            console.warn('[Catalog] Dendra Latest activity probe failed:', err);
            activeMeasureFieldsByServiceKey.set(job.serviceKey, null);
          }
        }));
        if (cancelled) return;

        // ── Create CatalogLayer for every visible dataset ────────────────
        const allLayers = new Map<string, CatalogLayer>();

        // Helper: create a CatalogLayer from a raw dataset + category
        const layerFromDataset = (d: RawDataset, categoryId: string): CatalogLayer => {
          const id = toLayerId(d.id);
          const ds = detectDataSource(d);
          return {
            id,
            name: d.display_title || d.service_name || `Dataset ${d.id}`,
            categoryId,
            dataSource: ds,
            icon: datasetIcon(ds),
            catalogMeta: {
              datasetId: d.id,
              serverBaseUrl: d.server_base_url ?? '',
              servicePath: d.service_path ?? '',
              hasFeatureServer: d.has_feature_server === 1,
              hasMapServer: d.has_map_server === 1,
              hasImageServer: d.has_image_server === 1,
              description: d.description ?? undefined,
              layerIdInService: d.layer_id ?? undefined,
              ...tagsFor(d),
            },
          };
        };

        /** Build category layer rows and synthesize service parents for multi-layer TNC services. */
        const buildLayersForCategory = (datasetIds: number[], categoryId: string): CatalogLayer[] => {
          const layers: CatalogLayer[] = [];
          const visibleDatasets = datasetIds
            .map(dsId => datasetById.get(dsId))
            .filter((d): d is RawDataset => !!d && isDatasetVisible(d));
          const seenServiceKeys = new Set<string>();

          for (const d of visibleDatasets) {
            const ds = detectDataSource(d);
            const serviceKey = serviceKeyForDataset(d);

            // Imagery mosaics (e.g. CHELSA bioclim): one service row, one child per
            // mosaic variable. Each child draws the same ImageServer locked to its tag.
            if (serviceKey && d.has_image_server === 1 && isImageryMosaicCatalogTag(d.catalog_tag)) {
              if (seenServiceKeys.has(serviceKey)) continue;
              seenServiceKeys.add(serviceKey);

              const serviceId = toServiceLayerId(d.id);
              const mosaicRow = layerFromDataset(d, categoryId);
              const children = expandMosaicVariableChildren({ parentId: serviceId, parent: mosaicRow });
              const parent: CatalogLayer = {
                ...mosaicRow,
                id: serviceId,
                catalogMeta: {
                  ...mosaicRow.catalogMeta!,
                  isMultiLayerService: true,
                  siblingLayers: children,
                },
              };

              layers.push(parent, ...children);
              allLayers.set(parent.id, parent);
              for (const child of children) allLayers.set(child.id, child);
              continue;
            }

            const canGroupAsMultiLayerService =
              !!serviceKey
              && (ds === 'tnc-arcgis' || ds === 'dendra' || ds === 'motus');

            // Flat rows for non-service sources (drone, gbif, external APIs, …).
            if (!canGroupAsMultiLayerService) {
              const layer = layerFromDataset(d, categoryId);
              layers.push(layer);
              allLayers.set(layer.id, layer);
              continue;
            }

            if (seenServiceKeys.has(serviceKey)) continue;
            seenServiceKeys.add(serviceKey);

            const serviceRows = (serviceGroups.get(serviceKey) ?? [])
              .filter(row => isDatasetVisible(row) && detectDataSource(row) === ds)
              .sort((a, b) => a.display_order - b.display_order);

            if (serviceRows.length <= 1) {
              const discoveredLayers = catalogLayersByDatasetId.get(d.id) ?? discoveredLayersByServiceKey.get(serviceKey) ?? [];
              if (discoveredLayers.length > 1) {
                const serviceDatasetId = d.id;
                const serviceId = toServiceLayerId(serviceDatasetId);

                const rawChildren = discoveredLayers.map((discoveredLayer): CatalogLayer => ({
                  id: `${serviceId}-layer-${discoveredLayer.id}`,
                  name: discoveredLayer.name,
                  categoryId,
                  dataSource: ds,
                  icon: datasetIcon(ds),
                  catalogMeta: {
                    datasetId: d.id,
                    serverBaseUrl: d.server_base_url ?? '',
                    servicePath: d.service_path ?? '',
                    hasFeatureServer: d.has_feature_server === 1,
                    hasMapServer: d.has_map_server === 1,
                    hasImageServer: d.has_image_server === 1,
                    description: d.description ?? undefined,
                    layerIdInService: discoveredLayer.id,
                    isMultiLayerService: true,
                    parentServiceId: serviceId,
                    ...tagsFor(d),
                  },
                }));

                const children = finalizeServiceChildren(serviceId, rawChildren, {
                  catalogTag: tagsFor(d).catalogTag,
                  measureFields: measureFieldsByServiceKey.get(serviceKey) ?? [],
                  activeMeasureFields: activeMeasureFieldsByServiceKey.get(serviceKey) ?? null,
                });

                const parent: CatalogLayer = {
                  id: serviceId,
                  name: d.service_name || d.display_title || `Service ${serviceDatasetId}`,
                  categoryId,
                  dataSource: ds,
                  icon: datasetIcon(ds),
                  catalogMeta: {
                    datasetId: serviceDatasetId,
                    serverBaseUrl: d.server_base_url ?? '',
                    servicePath: d.service_path ?? '',
                    hasFeatureServer: d.has_feature_server === 1,
                    hasMapServer: d.has_map_server === 1,
                    hasImageServer: d.has_image_server === 1,
                    description: d.description ?? undefined,
                    isMultiLayerService: true,
                    siblingLayers: children,
                    tableCount: catalogTableCountByDatasetId.get(serviceDatasetId) ?? 0,
                    ...tagsFor(d),
                  },
                };

                layers.push(parent, ...children);
                allLayers.set(parent.id, parent);
                for (const child of children) allLayers.set(child.id, child);
                continue;
              }

              if (discoveredLayers.length === 1) {
                const discovered = discoveredLayers[0];
                const layer = layerFromDataset(
                  {
                    ...d,
                    layer_id: discovered.id,
                    display_title: d.display_title || discovered.name,
                  },
                  categoryId,
                );
                layers.push(layer);
                allLayers.set(layer.id, layer);
                continue;
              }

              const layer = layerFromDataset(d, categoryId);
              layers.push(layer);
              allLayers.set(layer.id, layer);
              continue;
            }

            const serviceDatasetId = serviceRows[0].id;
            const serviceId = toServiceLayerId(serviceDatasetId);

            const rawChildren = serviceRows.map((row): CatalogLayer => ({
              id: toLayerId(row.id),
              name: row.display_title || row.service_name || `Dataset ${row.id}`,
              categoryId,
              dataSource: ds,
              icon: datasetIcon(ds),
              catalogMeta: {
                datasetId: row.id,
                serverBaseUrl: row.server_base_url ?? '',
                servicePath: row.service_path ?? '',
                hasFeatureServer: row.has_feature_server === 1,
                hasMapServer: row.has_map_server === 1,
                hasImageServer: row.has_image_server === 1,
                description: row.description ?? undefined,
                layerIdInService: row.layer_id ?? undefined,
                isMultiLayerService: true,
                parentServiceId: serviceId,
                ...tagsFor(row),
              },
            }));

            const children = finalizeServiceChildren(serviceId, rawChildren, {
              catalogTag: tagsFor(serviceRows[0]).catalogTag,
              measureFields: measureFieldsByServiceKey.get(serviceKey) ?? [],
              activeMeasureFields: activeMeasureFieldsByServiceKey.get(serviceKey) ?? null,
            });

            const parent: CatalogLayer = {
              id: serviceId,
              name: serviceRows[0].service_name || serviceRows[0].display_title || `Service ${serviceDatasetId}`,
              categoryId,
              dataSource: ds,
              icon: datasetIcon(ds),
              catalogMeta: {
                datasetId: serviceDatasetId,
                serverBaseUrl: serviceRows[0].server_base_url ?? '',
                servicePath: serviceRows[0].service_path ?? '',
                hasFeatureServer: serviceRows[0].has_feature_server === 1,
                hasMapServer: serviceRows[0].has_map_server === 1,
                hasImageServer: serviceRows[0].has_image_server === 1,
                description: serviceRows[0].description ?? undefined,
                isMultiLayerService: true,
                siblingLayers: children,
                tableCount: serviceRows.reduce(
                  (sum, row) => sum + (catalogTableCountByDatasetId.get(row.id) ?? 0),
                  0,
                ),
                ...tagsFor(serviceRows[0]),
              },
            };

            layers.push(parent, ...children);
            allLayers.set(parent.id, parent);
            for (const child of children) allLayers.set(child.id, child);
          }

          // Keep sorting consistent with catalog display_order. Parent + children
          // are grouped by their first child's dataset display order.
          layers.sort((a, b) => {
            const da = datasetById.get(a.catalogMeta!.datasetId)!;
            const db = datasetById.get(b.catalogMeta!.datasetId)!;
            return da.display_order - db.display_order;
          });
          return layers;
        };

        // ── Build category tree ──────────────────────────────────────────
        // Sort raw categories by display_order
        rawCats.sort((a, b) => a.display_order - b.display_order);

        // Separate top-level vs subcategories
        const topLevel = rawCats.filter(c => c.parent_id === null);
        const children = rawCats.filter(c => c.parent_id !== null);

        // Group children by parent_id
        const childrenByParent = new Map<number, RawCategory[]>();
        for (const c of children) {
          const arr = childrenByParent.get(c.parent_id!) ?? [];
          arr.push(c);
          childrenByParent.set(c.parent_id!, arr);
        }

        // Build Category objects. Climate (and a few others) nest more than
        // one level — e.g. Climate → CHELSA → Baseline — so attach every
        // descendant, not only direct children of the top-level categories.
        const buildCategoryNode = (raw: RawCategory, fallbackIcon: string): Category => {
          const catId = String(raw.id);
          const icon = CATEGORY_ICON_MAP[raw.name] ?? raw.icon ?? fallbackIcon;
          const datasetIds = catToDatasets.get(raw.id) ?? [];
          const subs = childrenByParent.get(raw.id) ?? [];
          const subcategories = subs.map((sub) => buildCategoryNode(sub, icon));
          return {
            id: catId,
            name: CATEGORY_DISPLAY_NAME_OVERRIDE[raw.name] ?? raw.name,
            icon,
            layers: buildLayersForCategory(datasetIds, catId),
            subcategories: subcategories.length > 0 ? subcategories : undefined,
            parentId: raw.parent_id != null ? String(raw.parent_id) : undefined,
          };
        };

        const categories: Category[] = topLevel.map((raw) => buildCategoryNode(raw, 'Folder'));

        // ── Inject synthetic external layers ─────────────────────────────
        for (const ext of EXTERNAL_LAYERS) {
          allLayers.set(ext.id, ext);
          const topLevel = categories.find(c => c.id === ext.categoryId);
          if (topLevel) {
            topLevel.layers.push(ext);
            continue;
          }

          // External layers may target a nested category (for example,
          // Observations under Species).
          const findCategory = (nodes: Category[]): Category | undefined => {
            for (const node of nodes) {
              if (node.id === ext.categoryId) return node;
              const nested = node.subcategories ? findCategory(node.subcategories) : undefined;
              if (nested) return nested;
            }
            return undefined;
          };
          findCategory(categories)?.layers.push(ext);
        }

        // ── Filter out empty "Uncategorized" if it has no layers ─────────
        const finalCategories = categories.filter(
          c => c.layers.length > 0 || (c.subcategories && c.subcategories.length > 0),
        );

        setState({
          categories: finalCategories,
          layerMap: allLayers,
          loading: false,
          error: null,
        });
    }

    async function loadWithRetries() {
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          await load();
          return;
        } catch (err) {
          if (cancelled) return;
          console.warn(
            `[CatalogRegistry] Catalog load attempt ${attempt}/${maxAttempts} failed:`,
            err,
          );
          if (attempt === maxAttempts) {
            console.error('[CatalogRegistry] Failed to load catalog:', err);
            setState((prev) => ({
              ...prev,
              loading: false,
              error: 'Data layers are currently unavailable. Please wait a few minutes and try refreshing again.',
            }));
            return;
          }
          await new Promise((resolve) => {
            window.setTimeout(resolve, 1200 * attempt);
          });
        }
      }
    }

    void loadWithRetries();
    return () => { cancelled = true; };
  }, []);

  return state;
}
