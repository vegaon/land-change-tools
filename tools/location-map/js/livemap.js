/**
 * 可縮放地圖（v1.5）：以 Leaflet 顯示 NLSC 圖磚與基地範圍，並把目前取景換算成出圖參數。
 * 地圖框固定為正方形，與輸出圖的地圖區同比例，擷取範圍即所見範圍。
 */
(function (global) {
  'use strict';

  const OUTPUT_PX = 2400; // 與 render.js 的 DETAIL_MAP_WIDTH 相同
  const MAX_NATIVE_ZOOM = 20;
  const ATTRIBUTION = '底圖：內政部國土測繪中心';
  let map = null;
  let layers = null;
  let current = 'EMAP';
  let siteLayer = null;
  let siteBounds = null;

  function tileLayer(name) {
    return global.L.tileLayer(`https://wmts.nlsc.gov.tw/wmts/${name}/default/GoogleMapsCompatible/{z}/{y}/{x}`, {
      minZoom: 9,
      maxZoom: 21,
      maxNativeZoom: MAX_NATIVE_ZOOM,
      attribution: ATTRIBUTION,
    });
  }

  function ensureMap(el) {
    if (map) return;
    if (!global.L) throw new Error('地圖元件未載入，請重新整理頁面後再試');
    map = global.L.map(el, { minZoom: 9, maxZoom: 21, zoomSnap: 0.5, zoomDelta: 0.5, wheelPxPerZoomLevel: 120 });
    map.attributionControl.setPrefix(false);
    layers = { EMAP: tileLayer('EMAP'), PHOTO2: tileLayer('PHOTO2') };
    layers[current].addTo(map);
    siteLayer = global.L.featureGroup().addTo(map);
  }

  /** 顯示基地。el 必須已在畫面上（有寬高），否則無法計算縮放。 */
  function show(el, parcels) {
    ensureMap(el);
    map.invalidateSize();
    siteLayer.clearLayers();
    for (const p of parcels) {
      const rings = (p.polygons || []).map((ring) => ring.map((pt) => [pt.lat, pt.lon]));
      const label = document.createElement('span');
      label.textContent = p.shortLabel || String(p.mainInt);
      global.L.polygon(rings, { color: '#8B0000', weight: 3, fillColor: '#D32F2F', fillOpacity: 0.22, interactive: false })
        .bindTooltip(label, { permanent: true, direction: 'center', className: 'livemap-label' })
        .addTo(siteLayer);
    }
    siteBounds = siteLayer.getBounds();
    home();
  }

  function home() {
    if (map && siteBounds) map.fitBounds(siteBounds.pad(1), { maxZoom: 19, animate: false });
  }

  function setLayer(name) {
    if (name !== 'EMAP' && name !== 'PHOTO2') return;
    if (map && name !== current) {
      map.removeLayer(layers[current]);
      layers[name].addTo(map);
    }
    current = name;
  }

  function setSiteVisible(visible) {
    if (!map) return;
    if (visible) siteLayer.addTo(map);
    else map.removeLayer(siteLayer);
  }

  /** 目前取景：地圖框寬度對應輸出 2400 px，因此輸出縮放層級要加上兩者寬度比。 */
  function getView() {
    if (!map) return null;
    const size = map.getSize();
    if (!size.x || !size.y) return null;
    const c = map.getCenter();
    return { lon: c.lng, lat: c.lat, zoom: map.getZoom() + Math.log2(OUTPUT_PX / size.x), layer: current };
  }

  global.LiveMap = { show, home, setLayer, setSiteVisible, getView, getMapForTest: () => map };
})(window);
