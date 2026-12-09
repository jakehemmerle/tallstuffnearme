"use client";

import { useCallback, useRef, useEffect, useState } from "react";
import Map, {
  NavigationControl,
  GeolocateControl,
  type MapRef,
  type GeolocateResultEvent,
  type ViewStateChangeEvent,
  type MapLayerMouseEvent,
} from "react-map-gl/maplibre";
// Imported here rather than left to react-map-gl's dynamic import, so the
// library downloads alongside the page's other scripts instead of after them.
import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { MapMarkers } from "./map-markers";
import { CARTO_POSITRON, DEFAULT_BOUNDS, DEFAULT_CENTER, DEFAULT_ZOOM } from "@/lib/constants";
import type { ObjectGeoJson, Bounds, ObjectGeoJsonProperties } from "@/lib/types";
import type { Feature, Point } from "geojson";

// The zoom GeolocateControl flies to (its default), shared with the
// destination search below so both describe the same view.
const GEOLOCATE_FIT = { maxZoom: 15 };

// The bounds MapLibre reports for an unrotated, untilted view: Web Mercator
// with 512 px tiles, as its transform computes them.
function viewBounds(center: maplibregl.LngLat, zoom: number, width: number, height: number): Bounds {
  const world = 512 * 2 ** zoom;
  const x = ((center.lng + 180) / 360) * world;
  const y = ((180 - (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (center.lat * Math.PI) / 360))) / 360) * world;
  const lng = (px: number) => (px / world) * 360 - 180;
  const lat = (py: number) => (360 / Math.PI) * Math.atan(Math.exp(((180 - (py / world) * 360) * Math.PI) / 180)) - 90;
  return {
    sw: { latitude: lat(y + height / 2), longitude: lng(x - width / 2) },
    ne: { latitude: lat(y - height / 2), longitude: lng(x + width / 2) },
  };
}

interface MapViewProps {
  data: ObjectGeoJson | null;
  // `immediate` skips the debounce that coalesces map moves.
  onBoundsChange: (
    bounds: Bounds,
    center: { latitude: number; longitude: number },
    immediate?: boolean
  ) => void;
  // A view the map is animating to; its search can start before it arrives.
  onBoundsPrefetch: (bounds: Bounds, center: { latitude: number; longitude: number }) => void;
  onFeatureClick: (feature: Feature<Point, ObjectGeoJsonProperties>) => void;
}

export function MapView({ data, onBoundsChange, onBoundsPrefetch, onFeatureClick }: MapViewProps) {
  const mapRef = useRef<MapRef | null>(null);
  const [mapError, setMapError] = useState(false);
  const hasFetchedRef = useRef(false);

  const extractBoundsAndFetch = useCallback((immediate = false) => {
    const map = mapRef.current;
    if (!map) return;
    const bounds = map.getBounds();
    const center = map.getCenter();
    hasFetchedRef.current = true;
    onBoundsChange(
      {
        sw: { latitude: bounds.getSouth(), longitude: bounds.getWest() },
        ne: { latitude: bounds.getNorth(), longitude: bounds.getEast() },
      },
      { latitude: center.lat, longitude: center.lng },
      immediate
    );
  }, [onBoundsChange]);

  const handleMoveEnd = useCallback(
    (_e: ViewStateChangeEvent) => {
      extractBoundsAndFetch();
    },
    [extractBoundsAndFetch]
  );

  // The initial view is known once the map exists, so search then rather than
  // after the basemap style, tiles and glyphs have loaded.
  const setMapRef = useCallback(
    (map: MapRef | null) => {
      mapRef.current = map;
      if (map && !hasFetchedRef.current) extractBoundsAndFetch(true);
    },
    [extractBoundsAndFetch]
  );

  const handleLoad = useCallback(() => {
    if (mapRef.current && process.env.NODE_ENV !== "production") {
      (window as unknown as Record<string, unknown>).__testMap = mapRef.current.getMap();
    }
    if (!hasFetchedRef.current) extractBoundsAndFetch(true);
  }, [extractBoundsAndFetch]);

  const handleClick = useCallback(
    (e: MapLayerMouseEvent) => {
      const features = e.features;
      if (features && features.length > 0) {
        onFeatureClick(
          features[0] as unknown as Feature<Point, ObjectGeoJsonProperties>
        );
      }
    },
    [onFeatureClick]
  );

  // Fallback: if map fails to load (e.g. no WebGL), fetch with default bounds
  useEffect(() => {
    if (mapError && !hasFetchedRef.current) {
      hasFetchedRef.current = true;
      onBoundsChange(
        DEFAULT_BOUNDS,
        { latitude: DEFAULT_CENTER.latitude, longitude: DEFAULT_CENTER.longitude }
      );
    }
  }, [mapError, onBoundsChange]);

  // GeolocateControl has just started flying to the user's position; search
  // that destination now rather than after the multi-second flight.
  const handleGeolocate = useCallback(
    (e: GeolocateResultEvent) => {
      const map = mapRef.current?.getMap();
      if (!map || map.getBearing() !== 0 || map.getPitch() !== 0) return;
      const { longitude, latitude, accuracy } = e.coords;
      const camera = map.cameraForBounds(
        maplibregl.LngLatBounds.fromLngLat(new maplibregl.LngLat(longitude, latitude), accuracy),
        { ...GEOLOCATE_FIT, bearing: 0 }
      );
      if (!camera?.center || camera.zoom === undefined) return;
      const center = maplibregl.LngLat.convert(camera.center);
      const container = map.getContainer();
      onBoundsPrefetch(
        viewBounds(center, Math.min(camera.zoom, map.getMaxZoom()), container.clientWidth, container.clientHeight),
        { latitude: center.lat, longitude: center.lng }
      );
    },
    [onBoundsPrefetch]
  );

  return (
    <Map
      ref={setMapRef}
      mapLib={maplibregl}
      initialViewState={{
        latitude: DEFAULT_CENTER.latitude,
        longitude: DEFAULT_CENTER.longitude,
        zoom: DEFAULT_ZOOM,
      }}
      style={{ width: "100%", height: "100%" }}
      mapStyle={CARTO_POSITRON}
      onMoveEnd={handleMoveEnd}
      onLoad={handleLoad}
      onError={() => setMapError(true)}
      onClick={handleClick}
      interactiveLayerIds={["objects-circle"]}
      cursor="auto"
    >
      <NavigationControl position="top-right" />
      <GeolocateControl position="top-right" fitBoundsOptions={GEOLOCATE_FIT} onGeolocate={handleGeolocate} />
      <MapMarkers data={data} />
    </Map>
  );
}
