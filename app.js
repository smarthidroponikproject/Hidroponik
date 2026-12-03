
/* =====================================================
   HYDROPONIC MONITOR
   Complete Application JavaScript
   MQTT + Sensor Calibration + Pump Calibration
===================================================== */


/* =====================================================
   1. GLOBAL CONFIGURATION
===================================================== */

const $ = id => document.getElementById(id);

const STORAGE_KEY = "hydroponic_mqtt_config_v1";
const CAL_KEY = "hydroponic_calibration_v2";
const PUMP_KEY = "hydroponic_pump_config_v1";
const THRESHOLD_KEY = "hydroponic_threshold_config_v1";

const defaultConfig = {
  brokerUrl: "",
  username: "",
  password: "",
  clientId: "hydro-web-" + Math.random().toString(16).slice(2, 10),
  prefix: "hidroponik/demo01"
};

function readStorage(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) || fallback;
  } catch {
    return fallback;
  }
}

let config = {
  ...defaultConfig,
  ...readStorage(STORAGE_KEY, {})
};
// Migrasi otomatis prefix lama agar cocok dengan ROOT_TOPIC pada firmware.
if (config.prefix === "hydroponic/esp32") config.prefix = "hidroponik/demo01";

let client = null;
let connected = false;
let deviceOnline = false;
let currentMode = "manual";
let chart = null;
let lastHeartbeat = 0;


/* =====================================================
   2. SENSOR CONFIGURATION
===================================================== */

const sensorValues = {
  airTemp: null,
  humidity: null,
  tds: null,
  ph: null,
  phVoltage: null,
  waterTemp: null
};

const history = {
  labels: [],
  airTemp: [],
  humidity: [],
  tds: [],
  ph: [],
  waterTemp: []
};

const metrics = [
  {
    key: "airTemp",
    label: "Suhu Udara",
    unit: "°C",
    min: 18,
    max: 35,
    low: 20,
    high: 30
  },
  {
    key: "humidity",
    label: "Kelembapan Udara",
    unit: "%",
    min: 0,
    max: 100,
    low: 50,
    high: 80
  },
  {
    key: "tds",
    label: "TDS Nutrisi",
    unit: "PPM",
    min: 0,
    max: 2000,
    low: 800,
    high: 1200
  },
  {
    key: "ph",
    label: "Kadar pH",
    unit: "pH",
    min: 0,
    max: 14,
    low: 5.5,
    high: 6.5
  },
  {
    key: "waterTemp",
    label: "Suhu Larutan",
    unit: "°C",
    min: 0,
    max: 40,
    low: 18,
    high: 26
  }
];


// Pulihkan threshold terakhir dari browser agar tidak kembali ke nilai default
// ketika halaman di-refresh. MQTT retained config tetap menjadi sumber sinkronisasi antarperangkat.
function applyThresholdValues(values, persist = true) {
  if (!values || typeof values !== "object") return false;

  let changed = false;
  metrics.forEach(metric => {
    const item = values[metric.key];
    if (!item) return;
    const low = Number(item.min);
    const high = Number(item.max);
    if (Number.isFinite(low) && Number.isFinite(high) && low < high) {
      metric.low = low;
      metric.high = high;
      changed = true;
    }
  });

  if (changed && persist) {
    saveLocal(THRESHOLD_KEY, Object.fromEntries(
      metrics.map(metric => [metric.key, { min: metric.low, max: metric.high }])
    ));
  }
  return changed;
}

applyThresholdValues(readStorage(THRESHOLD_KEY, {}), false);

/* =====================================================
   3. ACTUATOR CONFIGURATION
===================================================== */

const actuators = [
  {
    id: "ph_up",
    name: "Pompa pH Up",
    desc: "Menaikkan kadar pH larutan",
    pin: "GPIO27",
    icon: "+"
  },
  {
    id: "ph_down",
    name: "Pompa pH Down",
    desc: "Menurunkan kadar pH larutan",
    pin: "GPIO33",
    icon: "-"
  },
  {
    id: "nutrient_a",
    name: "Pompa Nutrisi A",
    desc: "Dosing nutrisi bagian A",
    pin: "GPIO19",
    icon: "A"
  },
  {
    id: "nutrient_b",
    name: "Pompa Nutrisi B",
    desc: "Dosing nutrisi bagian B",
    pin: "GPIO14",
    icon: "B"
  },
  {
    id: "water",
    name: "Pompa Air Bersih",
    desc: "Penambahan air ke tandon",
    pin: "GPIO25",
    icon: "◉"
  },
  {
    id: "exhaust",
    name: "Kipas Exhaust",
    desc: "Sirkulasi udara",
    pin: "GPIO13",
    icon: "✣"
  }
];

let actuatorState = Object.fromEntries(
  actuators.map(a => [a.id, false])
);


/* =====================================================
   4. PUMP CONFIGURATION
===================================================== */

const PUMP_IDS = [
  "ph_up",
  "ph_down",
  "nutrient_a",
  "nutrient_b",
  "water"
];

const defaultPumpConfig = {
  duration_ms: 10000,
  target_dose_ml: 5,
  flow_ml_s: 0,
  stddev_ml_s: 0,
  cv_percent: 0,
  calibrated: false,
  trials: [
    { volume_ml: "" },
    { volume_ml: "" },
    { volume_ml: "" }
  ]
};

function normalizePumpConfig(raw = {}) {
  const result = {};

  for (const id of PUMP_IDS) {
    const old = raw[id] || {};

    let trials = Array.isArray(old.trials)
      ? old.trials.slice(0, 3)
      : [];

    // Migrasi data kalibrasi lama.
    if (
      trials.length === 0 &&
      Number(old.measured_volume_ml) > 0
    ) {
      trials = [
        { volume_ml: Number(old.measured_volume_ml) }
      ];
    }

    while (trials.length < 3) {
      trials.push({ volume_ml: "" });
    }

    result[id] = {
      ...defaultPumpConfig,
      ...old,

      duration_ms: Number(
        old.test_duration_ms ||
        old.duration_ms ||
        defaultPumpConfig.duration_ms
      ),

      target_dose_ml: Number(
        old.target_dose_ml ??
        defaultPumpConfig.target_dose_ml
      ),

      flow_ml_s: Number(old.flow_ml_s || 0),
      stddev_ml_s: Number(old.stddev_ml_s || 0),
      cv_percent: Number(old.cv_percent || 0),

      calibrated: Boolean(old.calibrated),

      trials: trials.map(t => ({
        volume_ml: t?.volume_ml ?? ""
      }))
    };
  }

  return result;
}

let pumpConfig = normalizePumpConfig(
  readStorage(PUMP_KEY, {})
);


/* =====================================================
   5. GENERAL UTILITIES
===================================================== */

function toast(message) {
  const el = $("toast");

  if (!el) {
    console.log(message);
    return;
  }

  el.textContent = message;
  el.classList.add("show");

  clearTimeout(toast.timer);

  toast.timer = setTimeout(() => {
    el.classList.remove("show");
  }, 3000);
}

function formatNumber(value, digits = 2) {
  return Number(value).toFixed(digits);
}

function saveLocal(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function topic(suffix) {
  return `${config.prefix.replace(/\/+$/, "")}/${suffix}`;
}


/* =====================================================
   6. MQTT PUBLISH
===================================================== */

function publish(suffix, payload, retained = false) {
  if (!client || !connected) {
    toast("MQTT belum terhubung.");
    return false;
  }

  client.publish(
    topic(suffix),
    JSON.stringify(payload),
    {
      qos: 1,
      retain: retained
    },
    error => {
      if (error) {
        console.error(error);
        toast("Gagal mengirim data MQTT.");
      }
    }
  );

  return true;
}


/* =====================================================
   7. CONNECTION STATUS
===================================================== */

function setDot(id, online) {
  if ($(id)) {
    $(id).className =
      "status-dot " + (online ? "online" : "offline");
  }
}

function updateConnectionUI() {
  if ($("brokerStatus")) {
    $("brokerStatus").textContent =
      connected ? "MQTT Connected" : "MQTT Disconnected";
  }

  if ($("sideBrokerText")) {
    $("sideBrokerText").textContent =
      connected ? "Broker terhubung" : "Broker terputus";
  }

  if ($("brokerBadge")) {
    $("brokerBadge").textContent =
      connected ? "Connected" : "Disconnected";

    $("brokerBadge").className =
      "state " + (connected ? "good" : "danger");
  }

  if ($("brokerDetail")) {
    $("brokerDetail").textContent =
      connected ? config.brokerUrl : "Menunggu koneksi";
  }

  if ($("deviceStatus")) {
    $("deviceStatus").textContent =
      deviceOnline ? "ESP32 Online" : "ESP32 Offline";
  }

  if ($("deviceBadge")) {
    $("deviceBadge").textContent =
      deviceOnline ? "Online" : "Offline";

    $("deviceBadge").className =
      "state " + (deviceOnline ? "good" : "danger");
  }

  if ($("deviceDetail")) {
    $("deviceDetail").textContent =
      deviceOnline
        ? "Heartbeat diterima"
        : "Belum menerima heartbeat";
  }

  setDot("brokerDot", connected);
  setDot("sideBrokerDot", connected);
  setDot("deviceDot", deviceOnline);
}


/* =====================================================
   8. PAGE NAVIGATION
===================================================== */

function closeMobileSidebar() {
  const sidebar = $("sidebar");
  const menuButton = $("mobileMenu");
  const backdrop = $("sidebarBackdrop");

  sidebar?.classList.remove("open");
  document.body.classList.remove("sidebar-open");
  menuButton?.setAttribute("aria-expanded", "false");
  menuButton?.setAttribute("aria-label", "Buka menu");
  backdrop?.setAttribute("aria-hidden", "true");
}

function openMobileSidebar() {
  const sidebar = $("sidebar");
  const menuButton = $("mobileMenu");
  const backdrop = $("sidebarBackdrop");

  if (!sidebar) return;

  sidebar.classList.add("open");
  document.body.classList.add("sidebar-open");
  menuButton?.setAttribute("aria-expanded", "true");
  menuButton?.setAttribute("aria-label", "Tutup menu");
  backdrop?.setAttribute("aria-hidden", "false");
}

function setPage(name) {
  document.querySelectorAll(".page").forEach(page => {
    page.classList.toggle(
      "active",
      page.id === `page-${name}`
    );
  });

  document.querySelectorAll(".nav-link[data-page]").forEach(btn => {
    btn.classList.toggle(
      "active",
      btn.dataset.page === name
    );
  });

  const titles = {
    dashboard: "Dashboard",
    control: "Kontrol Aktuator",
    threshold: "Pengaturan Threshold",
    calibration: "Kalibrasi Sensor",
    pump: "Kalibrasi Pompa",
    settings: "Pengaturan MQTT"
  };

  if ($("pageTitle")) {
    $("pageTitle").textContent = titles[name] || "Dashboard";
  }

  closeMobileSidebar();

  if (name === "dashboard" && chart) {
    requestAnimationFrame(() => chart.resize());
  }
}

function initializeNavigation() {
  document.querySelectorAll(".nav-link[data-page]").forEach(btn => {
    btn.addEventListener("click", () => {
      setPage(btn.dataset.page);
    });
  });

  $("mobileMenu")?.addEventListener("click", () => {
    if ($("sidebar")?.classList.contains("open")) {
      closeMobileSidebar();
    } else {
      openMobileSidebar();
    }
  });

  $("sidebarBackdrop")?.addEventListener("click", closeMobileSidebar);

  document.addEventListener("keydown", event => {
    if (event.key === "Escape") closeMobileSidebar();
  });

  window.addEventListener("resize", () => {
    if (window.innerWidth > 900) closeMobileSidebar();
    if (chart) chart.resize();
  });
}

/* =====================================================
   9. CREATE PUMP PAGE IF MISSING
===================================================== */

/*
   Bagian ini memperbaiki masalah pada index.html.

   Jika halaman page-pump tidak ditemukan,
   JavaScript membuatnya secara otomatis.
*/

function createPumpPageIfMissing() {
  if ($("page-pump")) return;

  const main = document.querySelector(".main");

  if (!main) {
    console.error("Elemen .main tidak ditemukan.");
    return;
  }

  const footer = main.querySelector(".footer");

  const section = document.createElement("section");

  section.className = "page";
  section.id = "page-pump";

  section.innerHTML = `
        <div class="section-intro">
            <div>
                <h2>Kalibrasi Pompa</h2>
                <p>
                    Atur durasi kerja dan kalibrasi debit setiap pompa
                    untuk memperoleh takaran dosing yang lebih akurat.
                </p>
            </div>
            <span class="calibration-status ready">
                Pump Calibration
            </span>
        </div>

        <div class="cal-info">
            <div class="cal-info-icon">ⓘ</div>
            <div>
                <b>Petunjuk kalibrasi pompa</b>
                <p>
                    Jalankan pompa melalui prosedur pengujian yang aman
                    menggunakan wadah ukur. Masukkan durasi pengujian
                    dan volume cairan yang benar-benar dihasilkan.
                    Aplikasi akan menghitung debit pompa secara otomatis.
                </p>
            </div>
        </div>

        <div class="pump-summary-grid">
            <div class="pump-summary-card">
                <span>Jumlah pompa dosing</span>
                <strong>5</strong>
                <small>Pompa yang dapat dikalibrasi</small>
            </div>

            <div class="pump-summary-card">
                <span>Metode kalibrasi</span>
                <strong>Flow Rate</strong>
                <small>Perhitungan debit ml/detik</small>
            </div>

            <div class="pump-summary-card">
                <span>Perhitungan dosis</span>
                <strong>Otomatis</strong>
                <small>Berdasarkan durasi dan debit</small>
            </div>
        </div>

        <div class="pump-instruction">
            <b>Rumus perhitungan debit pompa</b>
            <div class="pump-formula">
                Debit = Volume cairan / Waktu pengujian
            </div>
            <div class="pump-formula">
                Dosis = Debit × Durasi aktivasi
            </div>
        </div>

        <div class="pump-calibration-list" id="pumpCalibrationList">
        </div>

        <div class="pump-total-panel">
            <div>
                <h3>Ringkasan konfigurasi pompa</h3>
                <p>
                    Periksa hasil kalibrasi sebelum mengirimnya ke ESP32.
                </p>
            </div>

            <div id="pumpSummary">
                Belum ada konfigurasi yang diperbarui.
            </div>

            <div class="pump-actions">
                <button class="btn btn-outline" id="resetPumpCalibration">
                    Reset nilai awal
                </button>

                <button class="btn btn-primary" id="savePump">
                    Simpan & Kirim ke ESP32
                </button>
            </div>
        </div>
    `;

  if (footer) {
    main.insertBefore(section, footer);
  } else {
    main.appendChild(section);
  }

  console.log("Halaman Kalibrasi Pompa berhasil dibuat.");
}


/* =====================================================
   10. MQTT SETTINGS
===================================================== */

function loadSettings() {
  if (!$("brokerUrl")) return;

  $("brokerUrl").value = config.brokerUrl;
  $("mqttUser").value = config.username;
  $("mqttPass").value = config.password;
  $("clientId").value = config.clientId;
  $("topicPrefix").value = config.prefix;

  updateTopicPreview();
}

function updateTopicPreview() {
  const prefix = (
    $("topicPrefix")?.value ||
    config.prefix
  ).replace(/\/+$/, "");

  const topics = {
    topicTelemetry: "telemetry",
    topicStatus: "status",
    topicCommand: "command",
    topicConfig: "config",
    topicAvailability: "availability"
  };

  Object.entries(topics).forEach(([id, suffix]) => {
    if ($(id)) {
      $(id).textContent = `${prefix}/${suffix}`;
    }
  });
}

function initializeMQTTSettings() {
  if ($("topicPrefix")) {
    $("topicPrefix").addEventListener(
      "input",
      updateTopicPreview
    );
  }

  if ($("mqttForm")) {
    $("mqttForm").addEventListener("submit", event => {
      event.preventDefault();

      config = {
        brokerUrl: $("brokerUrl").value.trim(),
        username: $("mqttUser").value,
        password: $("mqttPass").value,
        clientId: $("clientId").value.trim(),
        prefix: $("topicPrefix").value.trim().replace(/\/+$/, "")
      };

      saveLocal(STORAGE_KEY, config);

      updateTopicPreview();
      connectMQTT();
    });
  }

  if ($("disconnectBtn")) {
    $("disconnectBtn").addEventListener("click", () => {
      if (client) client.end(true);

      client = null;
      connected = false;

      updateConnectionUI();
      toast("Koneksi MQTT diputuskan.");
    });
  }
}


/* =====================================================
   11. CONNECT MQTT
===================================================== */

function connectMQTT() {
  if (!config.brokerUrl) {
    toast("Isi URL broker WebSocket terlebih dahulu.");
    return;
  }

  if (typeof mqtt === "undefined") {
    toast("Library MQTT.js tidak tersedia.");
    return;
  }

  if (client) {
    client.end(true);
  }

  connected = false;
  updateConnectionUI();

  toast("Menghubungkan ke broker MQTT...");

  try {
    client = mqtt.connect(config.brokerUrl, {
      clientId: config.clientId,
      username: config.username || undefined,
      password: config.password || undefined,
      clean: true,
      connectTimeout: 10000,
      reconnectPeriod: 3000,
      keepalive: 30
    });

    client.on("connect", () => {
      connected = true;
      updateConnectionUI();

      [
        topic("telemetry"),
        topic("status"),
        topic("availability"),
        topic("config"),
        topic("ack")
      ].forEach(t => {
        client.subscribe(t, { qos: 1 });
      });

      toast("Berhasil terhubung ke broker MQTT.");
    });

    client.on("reconnect", () => {
      connected = false;
      updateConnectionUI();
    });

    client.on("close", () => {
      connected = false;
      updateConnectionUI();
    });

    client.on("offline", () => {
      connected = false;
      updateConnectionUI();
    });

    client.on("error", error => {
      console.error("MQTT Error:", error);
      connected = false;
      updateConnectionUI();
    });

    client.on("message", (receivedTopic, buffer) => {
      handleMessage(receivedTopic, buffer.toString());
    });

  } catch (error) {
    console.error(error);
    toast("Tidak dapat memulai koneksi MQTT.");
  }
}


/* =====================================================
   12. MQTT MESSAGE HANDLER
===================================================== */

function handleMessage(receivedTopic, raw) {
  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    console.warn("Payload bukan JSON:", raw);
    return;
  }

  if (receivedTopic === topic("telemetry")) {
    handleTelemetry(data);
  }

  if (
    receivedTopic === topic("status") ||
    receivedTopic === topic("availability")
  ) {
    handleDeviceStatus(data);
  }

  // Konfigurasi threshold retained dari broker: sinkronkan ke tampilan dan browser.
  if (receivedTopic === topic("config") && data.type === "thresholds" && data.values) {
    if (applyThresholdValues(data.values, true)) {
      renderThresholds();
      renderSensors();
      toast("Konfigurasi threshold berhasil disinkronkan.");
    }
  }

  if (receivedTopic === topic("ack")) {
    const ackMessage = String(data.message || data.error || "");
    const ackText = ackMessage.toLowerCase();
    const isCalibrationAck =
      ackText.includes("kalibrasi") ||
      ackText.includes("calibration") ||
      ackText.includes("sensor calibration");

    if (data.ok === false) {
      console.warn("ACK ESP32 gagal:", ackMessage || "Periksa konfigurasi.");
      if (isCalibrationAck) {
        setCalibrationDeliveryStatus(
          "error",
          "Kalibrasi gagal diterapkan: " + (ackMessage || "Periksa nilai.")
        );
      }
      toast("ESP32 menolak konfigurasi: " + (ackMessage || "Periksa nilai."));
    } else if (data.ok === true && data.message) {
      console.info("ACK ESP32:", data.message);

      // ACK kalibrasi dari ESP32 harus memperbarui badge status,
      // bukan hanya dicatat di Console.
      if (isCalibrationAck) {
        setCalibrationDeliveryStatus(
          "success",
          "Berhasil diterapkan dan disimpan di ESP32"
        );
      }

      toast(data.message);
    }
  }
}

function firstDefined(object, keys) {
  for (const key of keys) {
    if (object[key] !== undefined && object[key] !== null) {
      const value = Number(object[key]);

      if (Number.isFinite(value)) return value;
    }
  }

  return null;
}


/* =====================================================
   13. SENSOR TELEMETRY
===================================================== */

function handleTelemetry(data) {
  const values = {
    airTemp: firstDefined(data, [
      "air_temp", "temperature_air", "suhu_udara", "airTemp"
    ]),
    humidity: firstDefined(data, [
      "humidity", "air_humidity", "kelembapan_udara"
    ]),
    tds: firstDefined(data, [
      "tds", "ppm", "nutrient_ppm"
    ]),
    ph: firstDefined(data, [
      "ph", "pH"
    ]),
    phVoltage: firstDefined(data, [
      "ph_voltage", "phVoltage", "voltage_ph", "ph_volt", "phV", "ph_voltage_v", "ph_adc_voltage"
    ]),
    waterTemp: firstDefined(data, [
      "water_temp", "solution_temp", "suhu_larutan", "ds18b20"
    ])
  };

  Object.entries(values).forEach(([key, value]) => {
    if (value !== null) {
      sensorValues[key] = value;
    }
  });

  renderSensors();

  const now = new Date();

  history.labels.push(
    now.toLocaleTimeString("id-ID", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit"
    })
  );

  metrics.forEach(metric => {
    history[metric.key].push(sensorValues[metric.key]);
  });

  if (history.labels.length > 30) {
    history.labels.shift();

    metrics.forEach(metric => {
      history[metric.key].shift();
    });
  }

  updateChart();

  if ($("lastUpdate")) {
    $("lastUpdate").textContent =
      now.toLocaleTimeString("id-ID");
  }

  lastHeartbeat = Date.now();
  deviceOnline = true;

  updateConnectionUI();
  
}

function handleDeviceStatus(data) {
  const status =
    typeof data === "string"
      ? data
      : data.status ?? data.state ?? data.availability;

  const online =
    status === true ||
    ["online", "connected", "1"].includes(
      String(status).toLowerCase()
    );

  const offline =
    status === false ||
    ["offline", "disconnected", "0"].includes(
      String(status).toLowerCase()
    );

  if (online) {
    deviceOnline = true;
    lastHeartbeat = Date.now();
  }

  if (offline) {
    deviceOnline = false;
  }

  if (data.mode) {
    updateModeFromDevice(data.mode);
  }

  if (data.actuators && typeof data.actuators === "object") {
    Object.entries(data.actuators).forEach(([key, value]) => {
      if (key in actuatorState) {
        actuatorState[key] = !!value;
      }
    });

    renderActuators();
  }

  updateConnectionUI();
}


/* =====================================================
   14. SENSOR DASHBOARD
===================================================== */

function metricState(value, metric) {
  if (value === null) {
    return ["Menunggu data", "neutral"];
  }

  if (value < metric.low || value > metric.high) {
    return ["Di luar batas", "warning"];
  }

  return ["Dalam batas", "good"];
}

function renderSensors() {
  metrics.forEach(metric => {
    const value = sensorValues[metric.key];
    const state = metricState(value, metric);

    if ($(metric.key)) {
      $(metric.key).textContent =
        value === null
          ? "--"
          : Number.isInteger(value)
            ? value
            : value.toFixed(metric.key === "ph" ? 2 : 1);
    }

    if ($(metric.key + "State")) {
      $(metric.key + "State").textContent = state[0];
      $(metric.key + "State").className = "state " + state[1];
    }

    if ($(metric.key + "Range")) {
      $(metric.key + "Range").textContent =
        `${metric.low}–${metric.high}`;
    }

    if ($(metric.key + "Bar")) {
      const percentage = value === null
        ? 0
        : Math.max(
          0,
          Math.min(
            100,
            ((value - metric.min) /
              (metric.max - metric.min)) * 100
          )
        );

      $(metric.key + "Bar").style.width = percentage + "%";
    }
  });

  // Tegangan mentah modul pH ditampilkan terpisah dari hasil konversi pH.
  if ($("phVoltage")) {
    const voltage = sensorValues.phVoltage;
    $("phVoltage").textContent =
      voltage === null ? "--" : `${voltage.toFixed(4)} V`;
  }
}


/* =====================================================
   15. ACTUATOR CONTROL
===================================================== */

function renderActuators() {
  if (!$("actuatorGrid")) return;

  $("actuatorGrid").innerHTML = actuators.map(a => `
        <article class="actuator-card">
            <div class="actuator-top">
                <div class="actuator-icon">${a.icon}</div>

                <button
                    class="toggle ${actuatorState[a.id] ? "on" : ""}"
                    data-actuator="${a.id}"
                    ${currentMode !== "manual" ? "disabled" : ""}
                ></button>
            </div>

            <h3>${a.name}</h3>
            <p>${a.desc}</p>
            <small class="pin-tag actuator-pin">${a.pin}</small>

            <div class="actuator-state">
                <span>Status aktuator</span>
                <b class="state ${actuatorState[a.id] ? "good" : "neutral"}">
                    ${actuatorState[a.id] ? "ON" : "OFF"}
                </b>
            </div>
        </article>
    `).join("");

  document.querySelectorAll("[data-actuator]").forEach(btn => {
    btn.addEventListener("click", () => {
      if (currentMode !== "manual") return;

      const id = btn.dataset.actuator;
      const next = !actuatorState[id];

      if (publish("command", {
        type: "actuator",
        id,
        state: next ? "ON" : "OFF",
        timestamp: Date.now()
      })) {
        actuatorState[id] = next;
        renderActuators();
      }
    });
  });
}


/* =====================================================
   16. OPERATING MODE
===================================================== */

function setMode(mode, send = true) {
  currentMode = mode;

  document.querySelectorAll(".mode-btn").forEach(btn => {
    btn.classList.toggle(
      "active",
      btn.dataset.mode === mode
    );
  });

  if ($("modeBadge")) {
    $("modeBadge").textContent =
      mode === "manual" ? "Manual" : "Otomatis";
  }

  if ($("modeNotice")) {
    $("modeNotice").textContent =
      mode === "manual"
        ? "Mode manual aktif. Aktuator dapat dikendalikan satu per satu."
        : "Mode otomatis aktif. Kendali dilakukan ESP32 berdasarkan threshold.";
  }

  renderActuators();

  if (send) {
    publish("command", {
      type: "mode",
      mode: mode.toUpperCase(),
      timestamp: Date.now()
    });
  }
}

function initializeMode() {
  document.querySelectorAll(".mode-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      setMode(btn.dataset.mode);
    });
  });
}

function updateModeFromDevice(mode) {
  const value = String(mode).toLowerCase();

  if (value.includes("auto")) {
    setMode("automatic", false);
  } else if (value.includes("manual")) {
    setMode("manual", false);
  }
}


/* =====================================================
   17. THRESHOLD SETTINGS
===================================================== */

function renderThresholds() {
  if (!$("thresholdRows")) return;

  $("thresholdRows").innerHTML = metrics.map(metric => `
        <tr>
            <td>${metric.label}</td>
            <td>
                <input
                    class="table-input"
                    type="number"
                    step="any"
                    id="low_${metric.key}"
                    value="${metric.low}"
                >
            </td>
            <td>
                <input
                    class="table-input"
                    type="number"
                    step="any"
                    id="high_${metric.key}"
                    value="${metric.high}"
                >
            </td>
            <td>${metric.unit}</td>
        </tr>
    `).join("");
}

function initializeThresholds() {
  if (!$("saveThresholds")) return;

  $("saveThresholds").addEventListener("click", () => {
    const values = {};
    let valid = true;

    metrics.forEach(metric => {
      const low = Number($("low_" + metric.key).value);
      const high = Number($("high_" + metric.key).value);

      if (
        !Number.isFinite(low) ||
        !Number.isFinite(high) ||
        low >= high
      ) {
        valid = false;
      }

      values[metric.key] = {
        min: low,
        max: high
      };
    });

    if (!valid) {
      toast("Periksa kembali nilai threshold.");
      return;
    }

    if (!publish("config", {
      type: "thresholds",
      values,
      timestamp: Date.now()
    }, true)) {
      return;
    }

    applyThresholdValues(values, true);
    renderThresholds();
    renderSensors();
    toast("Threshold dikirim dan disimpan di browser. Menunggu konfirmasi ESP32.");
  });
}


/* =====================================================
   18. SMART SENSOR CALIBRATION
===================================================== */

const calibrationResults = {
  dht22: null,
  tds: null,
  ph: null,
  ds18b20: null
};

const CAL_STATUS_KEY = "hydroponic_calibration_delivery_status_v1";
let calibrationDeliveryStatus = readStorage(CAL_STATUS_KEY, {
  state: "idle",
  message: ""
});

function setCalibrationDeliveryStatus(state, message) {
  calibrationDeliveryStatus = {
    state,
    message,
    updated_at: Date.now()
  };
  saveLocal(CAL_STATUS_KEY, calibrationDeliveryStatus);

  const statusEl = $("calibrationStatus");
  if (!statusEl) return;

  statusEl.textContent = message;
  statusEl.classList.toggle("ready", state === "ready" || state === "success");
  statusEl.classList.toggle("error", state === "error");
  statusEl.classList.toggle("pending", state === "pending");
}

function getNumber(id) {
  const element = $(id);

  if (!element) return null;

  const value = element.value.trim();

  if (value === "") return null;

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

function linearRegression(points) {
  if (points.length < 2) {
    throw new Error("Minimal dua titik kalibrasi diperlukan.");
  }

  const n = points.length;

  const sumX = points.reduce((s, p) => s + p.raw, 0);
  const sumY = points.reduce((s, p) => s + p.ref, 0);

  const sumXY = points.reduce(
    (s, p) => s + p.raw * p.ref, 0
  );

  const sumXX = points.reduce(
    (s, p) => s + p.raw * p.raw, 0
  );

  const denominator = n * sumXX - sumX * sumX;

  if (Math.abs(denominator) < 1e-12) {
    throw new Error("Nilai sensor pada titik kalibrasi harus berbeda.");
  }

  const slope =
    (n * sumXY - sumX * sumY) / denominator;

  const offset =
    (sumY - slope * sumX) / n;

  if (
    !Number.isFinite(slope) ||
    !Number.isFinite(offset) ||
    slope <= 0
  ) {
    throw new Error("Hasil kalibrasi tidak valid.");
  }

  const meanY = sumY / n;

  const ssTotal = points.reduce(
    (s, p) => s + Math.pow(p.ref - meanY, 2), 0
  );

  const ssResidual = points.reduce(
    (s, p) => s + Math.pow(
      p.ref - (slope * p.raw + offset), 2
    ), 0
  );

  const rSquared = ssTotal === 0
    ? 1
    : 1 - ssResidual / ssTotal;

  return {
    slope,
    offset,
    rSquared,
    points
  };
}

function updateCalibrationSummary() {
  const labels = {
    dht22: "DHT22",
    tds: "TDS",
    ph: "pH",
    ds18b20: "DS18B20"
  };

  const rows = Object.entries(calibrationResults)
    .filter(([key, value]) => value !== null)
    .map(([key, value]) => {
      let slope = "-";
      let offset = "-";
      let quality = "Offset";

      if (key === "dht22") {
        slope = "1";
        offset = "Suhu & RH";
      } else {
        slope = formatNumber(value.slope, 5);
        offset = formatNumber(value.offset, 5);

        if (value.rSquared !== undefined) {
          quality =
            (value.rSquared * 100).toFixed(2) + "%";
        }
      }

      return `
                <tr>
                    <td>${labels[key]}</td>
                    <td>${slope}</td>
                    <td>${offset}</td>
                    <td>${quality}</td>
                </tr>
            `;
    }).join("");

  if (!$("calSummaryContent")) return;

  if (!rows) {
    $("calSummaryContent").innerHTML =
      "<p>Belum ada parameter kalibrasi yang dihitung.</p>";

    $("calibrationStatus").textContent = "Belum dikalibrasi";
    $("calibrationStatus").classList.remove("ready");

    return;
  }

  $("calSummaryContent").innerHTML = `
        <div style="overflow-x:auto">
            <table>
                <thead>
                    <tr>
                        <th>Sensor</th>
                        <th>Slope</th>
                        <th>Offset</th>
                        <th>Kualitas R²</th>
                    </tr>
                </thead>
                <tbody>${rows}</tbody>
            </table>
        </div>
    `;

  if (calibrationDeliveryStatus.state === "success") {
    setCalibrationDeliveryStatus(
      "success",
      calibrationDeliveryStatus.message || "Kalibrasi berhasil diterapkan dan disimpan di ESP32"
    );
  } else {
    setCalibrationDeliveryStatus("ready", "Hasil siap dikirim");
  }
}

function initializeSensorCalibration() {

  // DHT22

  if ($("calculateDHT")) {
    $("calculateDHT").addEventListener("click", () => {
      try {
        const tempRaw = getNumber("dhtTempRaw");
        const tempRef = getNumber("dhtTempRef");
        const humidityRaw = getNumber("dhtHumidityRaw");
        const humidityRef = getNumber("dhtHumidityRef");

        if (
          tempRaw === null ||
          tempRef === null ||
          humidityRaw === null ||
          humidityRef === null
        ) {
          throw new Error("Lengkapi seluruh nilai DHT22.");
        }

        if (
          tempRaw < -40 || tempRaw > 80 ||
          tempRef < -40 || tempRef > 80 ||
          humidityRaw < 0 || humidityRaw > 100 ||
          humidityRef < 0 || humidityRef > 100
        ) {
          throw new Error("Nilai DHT22 di luar rentang valid.");
        }

        const tempOffset = tempRef - tempRaw;
        const humidityOffset = humidityRef - humidityRaw;

        calibrationResults.dht22 = {
          temperature: {
            slope: 1,
            offset: tempOffset
          },
          humidity: {
            slope: 1,
            offset: humidityOffset
          }
        };

        $("dhtTempResult").textContent =
          `Offset suhu: ${formatNumber(tempOffset, 3)} °C`;

        $("dhtHumidityResult").textContent =
          `Offset kelembapan: ${formatNumber(humidityOffset, 3)} %`;

        updateCalibrationSummary();
        toast("Kalibrasi DHT22 berhasil dihitung.");

      } catch (error) {
        toast(error.message);
      }
    });
  }


  // TDS

  if ($("calculateTDS")) {
    $("calculateTDS").addEventListener("click", () => {
      try {
        const points = [
          {
            raw: getNumber("tdsRaw1"),
            ref: getNumber("tdsRef1")
          },
          {
            raw: getNumber("tdsRaw2"),
            ref: getNumber("tdsRef2")
          }
        ];

        if (points.some(p => p.raw === null || p.ref === null)) {
          throw new Error("Lengkapi kedua titik kalibrasi TDS.");
        }

        if (points.some(p =>
          p.raw < 0 || p.raw > 10000 ||
          p.ref < 0 || p.ref > 10000
        )) {
          throw new Error("Nilai TDS di luar rentang valid.");
        }

        const result = linearRegression(points);

        calibrationResults.tds = result;

        $("tdsResult").innerHTML = `
                    <span>Hasil kalibrasi TDS</span>
                    <b>
                        Slope: ${formatNumber(result.slope)}<br>
                        Offset: ${formatNumber(result.offset)} PPM<br>
                        R²: ${(result.rSquared * 100).toFixed(2)}%
                    </b>
                `;

        updateCalibrationSummary();
        toast("Kalibrasi TDS berhasil dihitung.");

      } catch (error) {
        toast(error.message);
      }
    });
  }


  // pH

  if ($("calculatePH")) {
    $("calculatePH").addEventListener("click", () => {
      try {
        const raw1 = getNumber("phRaw1");
        const raw2 = getNumber("phRaw2");
        const raw3 = getNumber("phRaw3");

        const ref1 = getNumber("phRef1");
        const ref2 = getNumber("phRef2");
        const ref3 = getNumber("phRef3");

        if (
          raw1 === null || raw2 === null || raw3 === null ||
          ref1 === null || ref2 === null || ref3 === null
        ) {
          throw new Error("Lengkapi tegangan dan nilai referensi untuk ketiga titik pH.");
        }

        // raw = tegangan sensor (Volt), ref = nilai pH buffer.
        const points = [
          { raw: raw1, ref: ref1 },
          { raw: raw2, ref: ref2 },
          { raw: raw3, ref: ref3 }
        ];

        if (points.some(p =>
          p.raw < 0 || p.raw > 3.3 ||
          p.ref < 0 || p.ref > 14
        )) {
          throw new Error("Tegangan harus 0–3,3 V dan referensi pH harus 0–14.");
        }

        const result = linearRegression(points);

        calibrationResults.ph = result;

        $("phResult").innerHTML = `
                    <span>Hasil regresi pH (${points.length} titik; input tegangan/V)</span>
                    <b>
                        Slope: ${formatNumber(result.slope)}<br>
                        Offset: ${formatNumber(result.offset)}<br>
                        R²: ${(result.rSquared * 100).toFixed(2)}%
                    </b>
                `;

        updateCalibrationSummary();
        toast("Kalibrasi pH berhasil dihitung.");

      } catch (error) {
        toast(error.message);
      }
    });
  }


  // DS18B20

  if ($("calculateDS")) {
    $("calculateDS").addEventListener("click", () => {
      try {
        const raw = getNumber("dsRaw");
        const ref = getNumber("dsRef");

        if (raw === null || ref === null) {
          throw new Error("Lengkapi nilai DS18B20 dan referensi.");
        }

        if (
          raw < -55 || raw > 125 ||
          ref < -55 || ref > 125
        ) {
          throw new Error("Suhu di luar rentang DS18B20.");
        }

        const offset = ref - raw;

        calibrationResults.ds18b20 = {
          slope: 1,
          offset
        };

        $("dsResult").textContent =
          `Offset suhu: ${formatNumber(offset, 3)} °C`;

        updateCalibrationSummary();
        toast("Kalibrasi DS18B20 berhasil dihitung.");

      } catch (error) {
        toast(error.message);
      }
    });
  }


  // SEND SENSOR CALIBRATION

  if ($("sendAllCalibration")) {
    $("sendAllCalibration").addEventListener("click", () => {
      try {
        if (!connected) {
          throw new Error("MQTT belum terhubung.");
        }

        if (!Object.values(calibrationResults).some(v => v !== null)) {
          throw new Error("Belum ada hasil kalibrasi.");
        }

        const parameters = {};

        if (calibrationResults.dht22) {
          parameters.dht22 = calibrationResults.dht22;
        }

        if (calibrationResults.tds) {
          parameters.tds = calibrationResults.tds;
        }

        if (calibrationResults.ph) {
          parameters.ph = calibrationResults.ph;
        }

        if (calibrationResults.ds18b20) {
          parameters.ds18b20 = calibrationResults.ds18b20;
        }

        const payload = {
          type: "sensor_calibration_v2",
          version: 2,
          timestamp: Date.now(),
          parameters
        };

        if (publish("config", payload, false)) {
          saveLocal(CAL_KEY, payload);

          setCalibrationDeliveryStatus(
            "pending",
            "Terkirim - menunggu konfirmasi ESP32"
          );

          toast("Kalibrasi sensor dikirim ke ESP32. Menunggu ACK.");
        }

      } catch (error) {
        toast(error.message);
      }
    });
  }

}


/* =====================================================
   19. PUMP CALIBRATION ENGINE
   Maksimal 3 pengujian untuk setiap pompa
===================================================== */

// Menghitung debit pompa (ml/detik).
function calculatePumpFlow(durationMs, volumeMl) {
  if (
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    !Number.isFinite(volumeMl) ||
    volumeMl <= 0
  ) {
    throw new Error("Durasi dan volume harus lebih dari nol.");
  }

  return volumeMl / (durationMs / 1000);
}


// Menghitung volume keluaran pompa.
function calculatePumpDose(flowMlS, durationMs) {
  if (
    !Number.isFinite(flowMlS) ||
    flowMlS <= 0 ||
    !Number.isFinite(durationMs) ||
    durationMs < 0
  ) {
    return 0;
  }

  return flowMlS * (durationMs / 1000);
}


// Menghitung durasi untuk mencapai target dosis.
function calculatePumpDuration(flowMlS, targetDoseMl) {
  if (
    !Number.isFinite(flowMlS) ||
    flowMlS <= 0 ||
    !Number.isFinite(targetDoseMl) ||
    targetDoseMl <= 0
  ) {
    throw new Error("Debit dan target dosis harus lebih besar dari nol.");
  }

  return (targetDoseMl / flowMlS) * 1000;
}


// Menghitung rata-rata, standar deviasi, dan CV.
function getPumpStats(id) {
  const pump = pumpConfig[id];
  const durationMs = Number(pump.duration_ms);

  const flows = pump.trials
    .slice(0, 3)
    .map(trial => Number(trial.volume_ml))
    .filter(volume =>
      Number.isFinite(volume) && volume > 0
    )
    .map(volume =>
      calculatePumpFlow(durationMs, volume)
    );

  if (flows.length === 0) {
    return {
      count: 0,
      average: 0,
      stddev: 0,
      cv: 0,
      flows: []
    };
  }

  const average =
    flows.reduce((sum, value) => sum + value, 0) /
    flows.length;

  const variance =
    flows.reduce(
      (sum, value) =>
        sum + Math.pow(value - average, 2),
      0
    ) / flows.length;

  const stddev = Math.sqrt(variance);

  const cv = average > 0
    ? (stddev / average) * 100
    : 0;

  return {
    count: flows.length,
    average,
    stddev,
    cv,
    flows
  };
}


function updatePumpStats(id) {
  const stats = getPumpStats(id);

  pumpConfig[id].flow_ml_s = stats.average;
  pumpConfig[id].stddev_ml_s = stats.stddev;
  pumpConfig[id].cv_percent = stats.cv;
  pumpConfig[id].calibrated = stats.count > 0;

  return stats;
}


/* =====================================================
   20. RENDER PUMP CALIBRATION
===================================================== */

function renderPumps() {
  // PENTING: ID harus sama dengan index.html.
  const container = $("pumpCalibrationCards");

  if (!container) {
    console.error(
      "Elemen #pumpCalibrationCards tidak ditemukan."
    );
    return;
  }

  container.innerHTML = PUMP_IDS.map(id => {
    const actuator = actuators.find(a => a.id === id);
    const pump = pumpConfig[id];

    const stats = updatePumpStats(id);

    const targetDose =
      Number(pump.target_dose_ml) || 0;

    const dosingMs =
      stats.average > 0 && targetDose > 0
        ? calculatePumpDuration(
          stats.average,
          targetDose
        )
        : 0;

    // Membuat tiga kartu pengujian.
    const trialFields = pump.trials.map(
      (trial, trialIndex) => {

        const volume =
          trial.volume_ml === ""
            ? ""
            : Number(trial.volume_ml);

        const flow =
          volume > 0
            ? calculatePumpFlow(
              Number(pump.duration_ms),
              volume
            )
            : null;

        return `
                    <div class="pump-trial">

                        <div class="pump-trial-head">
                            <span class="pump-trial-number">
                                Pengujian ${trialIndex + 1}
                            </span>

                            <span class="pump-trial-flow">
                                ${flow === null
            ? "Belum diukur"
            : `${formatNumber(flow, 4)} ml/s`
          }
                            </span>
                        </div>

                        <label for="pump-volume-${id}-${trialIndex}">
                            Volume terukur (ml)
                        </label>

                        <input
                            id="pump-volume-${id}-${trialIndex}"
                            class="pump-trial-volume"
                            data-pump="${id}"
                            data-trial="${trialIndex}"
                            type="number"
                            min="0"
                            step="any"
                            placeholder="Masukkan hasil ukur"
                            value="${volume === "" ? "" : volume}"
                        >

                        <button
                            type="button"
                            class="btn btn-outline pump-test-button"
                            data-pump="${id}"
                            data-trial="${trialIndex}"
                        >
                            Jalankan uji ${trialIndex + 1}
                        </button>

                    </div>
                `;
      }
    ).join("");

    return `
            <article
                class="pump-cal-card"
                data-pump-card="${id}"
            >

                <div class="pump-card-heading">

                    <div class="pump-card-icon">
                        ${actuator.icon}
                    </div>

                    <div class="pump-card-title">
                        <h3>${actuator.name}</h3>
                        <p>${actuator.desc}</p>
                        <small class="pin-tag pump-card-pin">${actuator.pin}</small>
                    </div>

                    <span class="state ${stats.count ? "good" : "neutral"
      }">
                        ${stats.count}/3 pengujian
                    </span>

                </div>


                <div class="pump-input-grid">

                    <div class="pump-field">

                        <label for="pump-duration-${id}">
                            Durasi setiap pengujian (ms)
                        </label>

                        <input
                            id="pump-duration-${id}"
                            class="pump-test-duration"
                            data-pump="${id}"
                            type="number"
                            min="100"
                            max="30000"
                            step="100"
                            value="${pump.duration_ms}"
                        >

                        <small>
                            Contoh 10.000 ms = 10 detik.
                            Gunakan durasi yang sama untuk ketiga pengujian.
                        </small>

                    </div>


                    <div class="pump-field">

                        <label for="pump-target-${id}">
                            Target dosis (ml)
                        </label>

                        <input
                            id="pump-target-${id}"
                            class="pump-target-dose"
                            data-pump="${id}"
                            type="number"
                            min="0.01"
                            step="any"
                            value="${targetDose}"
                        >

                        <small>
                            Volume cairan yang ingin dikeluarkan.
                        </small>

                    </div>

                </div>


                <div class="pump-trial-grid">
                    ${trialFields}
                </div>


                <div class="pump-dose-result">

                    <div>
                        <span>Debit rata-rata</span>

                        <strong>
                            ${stats.count
        ? `${formatNumber(stats.average, 4)} ml/s`
        : "-- ml/s"
      }
                        </strong>
                    </div>

                    <div>
                        <span>Durasi target dosis</span>

                        <strong>
                            ${dosingMs
        ? `${Math.round(dosingMs)} ms`
        : "-- ms"
      }
                        </strong>
                    </div>

                    <div>
                        <span>Simpangan baku debit</span>

                        <strong>
                            ${stats.count
        ? `${formatNumber(stats.stddev, 4)} ml/s`
        : "--"
      }
                        </strong>
                    </div>

                    <div>
                        <span>Koefisien variasi (CV)</span>

                        <strong>
                            ${stats.count
        ? `${formatNumber(stats.cv, 2)}%`
        : "--"
      }
                        </strong>
                    </div>

                </div>


                <div
                    class="pump-feedback ${stats.count ? "success" : ""}"
                    id="pump-feedback-${id}"
                >
                    ${stats.count
        ? `${stats.count} pengujian tercatat.`
        : "Belum ada hasil pengujian."
      }
                </div>


                <div class="pump-card-actions">

                    <button
                        type="button"
                        class="btn btn-outline calculate-pump"
                        data-pump="${id}"
                    >
                        Hitung rata-rata
                    </button>

                    <button
                        type="button"
                        class="btn btn-outline reset-pump"
                        data-pump="${id}"
                    >
                        Reset pompa ini
                    </button>

                </div>

            </article>
        `;
  }).join("");

  renderPumpSummary();
}


/* =====================================================
   21. PUMP TEST MQTT COMMAND
===================================================== */

function runPumpTest(id, trialIndex) {
  const durationInput = document.querySelector(
    `.pump-test-duration[data-pump="${id}"]`
  );

  const durationMs = Number(durationInput?.value);

  if (
    !Number.isFinite(durationMs) ||
    durationMs < 100 ||
    durationMs > 30000
  ) {
    toast("Durasi pengujian harus 100–30000 ms.");
    return;
  }

  if (!connected) {
    toast("MQTT belum terhubung.");
    return;
  }

  pumpConfig[id].duration_ms = durationMs;

  const payload = {
    type: "pump_test",
    pump_id: id,
    trial: trialIndex + 1,
    duration_ms: durationMs,
    timestamp: Date.now()
  };

  if (!publish("command", payload, false)) {
    return;
  }

  saveLocal(PUMP_KEY, pumpConfig);

  toast(
    `Perintah pengujian ${trialIndex + 1} dikirim. Ukur volume setelah pompa berhenti.`
  );
}


/* =====================================================
   22. CALCULATE PUMP AVERAGE
===================================================== */

function calculateSinglePump(id) {
  const durationInput = document.querySelector(
    `.pump-test-duration[data-pump="${id}"]`
  );

  const targetInput = document.querySelector(
    `.pump-target-dose[data-pump="${id}"]`
  );

  const durationMs = Number(durationInput?.value);
  const targetDose = Number(targetInput?.value);

  if (
    !Number.isFinite(durationMs) ||
    durationMs < 100 ||
    durationMs > 30000
  ) {
    toast("Durasi pengujian harus 100–30000 ms.");
    return;
  }

  if (
    !Number.isFinite(targetDose) ||
    targetDose <= 0
  ) {
    toast("Target dosis harus lebih besar dari nol.");
    return;
  }

  pumpConfig[id].duration_ms = durationMs;
  pumpConfig[id].target_dose_ml = targetDose;

  const stats = updatePumpStats(id);

  if (!stats.count) {
    toast("Masukkan minimal satu hasil volume pengujian.");
    return;
  }

  saveLocal(PUMP_KEY, pumpConfig);

  renderPumps();

  toast(
    `Debit rata-rata ${id}: ${formatNumber(stats.average, 4)} ml/s.`
  );
}


function updatePumpTrial(id, trialIndex, rawValue) {
  if (
    !pumpConfig[id] ||
    trialIndex < 0 ||
    trialIndex > 2
  ) {
    return;
  }

  if (rawValue === "") {
    pumpConfig[id].trials[trialIndex].volume_ml = "";
    updatePumpStats(id);
    return;
  }

  const volume = Number(rawValue);

  if (!Number.isFinite(volume) || volume <= 0) {
    return;
  }

  pumpConfig[id].trials[trialIndex].volume_ml = volume;

  updatePumpStats(id);
}


/* =====================================================
   23. RESET SINGLE PUMP
===================================================== */

function resetSinglePump(id) {
  if (!PUMP_IDS.includes(id)) return;

  pumpConfig[id] = {
    ...defaultPumpConfig,

    trials: [
      { volume_ml: "" },
      { volume_ml: "" },
      { volume_ml: "" }
    ]
  };

  saveLocal(PUMP_KEY, pumpConfig);

  renderPumps();

  toast("Data kalibrasi pompa berhasil direset.");
}


/* =====================================================
   24. PUMP CALIBRATION SUMMARY
===================================================== */

function renderPumpSummary() {
  // ID harus sesuai dengan index.html.
  const container = $("pumpCalibrationSummary");

  if (!container) return;

  const rows = PUMP_IDS.map(id => {
    const actuator = actuators.find(a => a.id === id);

    const stats = updatePumpStats(id);
    const pump = pumpConfig[id];

    const target = Number(pump.target_dose_ml) || 0;

    const doseMs =
      stats.average > 0 && target > 0
        ? calculatePumpDuration(stats.average, target)
        : 0;

    return `
            <tr>

                <td>${actuator.name}</td>

                <td>${stats.count}/3</td>

                <td>
                    ${stats.count
        ? `${formatNumber(stats.average, 4)} ml/s`
        : "Belum dikalibrasi"
      }
                </td>

                <td>
                    ${stats.count
        ? `${formatNumber(stats.cv, 2)}%`
        : "--"
      }
                </td>

                <td>
                    ${doseMs
        ? `${Math.round(doseMs)} ms`
        : "--"
      }
                </td>

            </tr>
        `;
  }).join("");

  container.innerHTML = `
        <div class="table-scroll">

            <table>

                <thead>
                    <tr>
                        <th>Pompa</th>
                        <th>Pengujian</th>
                        <th>Debit rata-rata</th>
                        <th>CV</th>
                        <th>Durasi target dosis</th>
                    </tr>
                </thead>

                <tbody>
                    ${rows}
                </tbody>

            </table>

        </div>
    `;
}


/* =====================================================
   25. SAVE AND SEND PUMP CALIBRATION
===================================================== */

function savePumpCalibration() {
  try {
    const values = {};

    for (const id of PUMP_IDS) {
      const durationMs =
        Number(pumpConfig[id].duration_ms);

      const targetDose =
        Number(pumpConfig[id].target_dose_ml);

      const stats = updatePumpStats(id);

      // Pompa tanpa hasil pengujian dilewati.
      if (!stats.count) continue;

      if (
        durationMs < 100 ||
        durationMs > 30000 ||
        targetDose <= 0
      ) {
        throw new Error(
          `Periksa kembali parameter pompa ${id}.`
        );
      }

      const dosingDurationMs =
        calculatePumpDuration(
          stats.average,
          targetDose
        );

      values[id] = {
        test_duration_ms: durationMs,

        trials: pumpConfig[id].trials
          .filter(t => Number(t.volume_ml) > 0)
          .map(t => ({
            measured_volume_ml:
              Number(t.volume_ml)
          })),

        trial_count: stats.count,

        flow_ml_s: stats.average,

        flow_stddev_ml_s: stats.stddev,

        flow_cv_percent: stats.cv,

        target_dose_ml: targetDose,

        dosing_duration_ms:
          Math.round(dosingDurationMs)
      };
    }

    if (Object.keys(values).length === 0) {
      throw new Error(
        "Belum ada pompa yang memiliki hasil kalibrasi."
      );
    }

    const payload = {
      type: "pump_calibration",
      version: 3,
      timestamp: Date.now(),
      pumps: values
    };

    // Simpan lokal.
    saveLocal(PUMP_KEY, pumpConfig);

    if (connected) {
      publish("config", payload, false);

      toast(
        "Kalibrasi dikirim ke ESP32. Pastikan ACK sukses muncul di Serial Monitor."
      );
    } else {
      toast(
        "Kalibrasi tersimpan di browser. MQTT belum terhubung, data belum dikirim ke ESP32."
      );
    }

    renderPumps();

  } catch (error) {
    toast(error.message);
  }
}


/* =====================================================
   26. INITIALIZE PUMP CALIBRATION
===================================================== */

function initializePumpCalibration() {
  const container = $("pumpCalibrationCards");

  if (!container) {
    console.error(
      "Elemen #pumpCalibrationCards tidak ditemukan di index.html."
    );
    return;
  }

  renderPumps();


  // Event input.
  container.addEventListener("input", event => {
    const target = event.target;

    if (target.matches(".pump-trial-volume")) {
      const id = target.dataset.pump;

      const trialIndex =
        Number(target.dataset.trial);

      updatePumpTrial(
        id,
        trialIndex,
        target.value
      );

      const card = target.closest(".pump-cal-card");

      const trial = target.closest(".pump-trial");

      const flowLabel =
        trial?.querySelector(".pump-trial-flow");

      const volume = Number(target.value);

      const duration = Number(
        card?.querySelector(".pump-test-duration")?.value
      );

      if (flowLabel) {
        flowLabel.textContent =
          volume > 0 && duration > 0
            ? `${formatNumber(
              calculatePumpFlow(duration, volume),
              4
            )} ml/s`
            : "Belum diukur";
      }
    }

    if (target.matches(".pump-test-duration")) {
      const id = target.dataset.pump;

      pumpConfig[id].duration_ms =
        Number(target.value);
    }

    if (target.matches(".pump-target-dose")) {
      const id = target.dataset.pump;

      pumpConfig[id].target_dose_ml =
        Number(target.value);
    }
  });


  // Event tombol.
  container.addEventListener("click", event => {
    const testButton =
      event.target.closest(".pump-test-button");

    const calcButton =
      event.target.closest(".calculate-pump");

    const resetButton =
      event.target.closest(".reset-pump");


    if (testButton) {
      runPumpTest(
        testButton.dataset.pump,
        Number(testButton.dataset.trial)
      );
    }

    if (calcButton) {
      calculateSinglePump(
        calcButton.dataset.pump
      );
    }

    if (resetButton) {
      resetSinglePump(
        resetButton.dataset.pump
      );
    }
  });


  // Simpan konfigurasi.
  if ($("savePumpCalibration")) {
    $("savePumpCalibration").addEventListener(
      "click",
      savePumpCalibration
    );
  }


  // Reset seluruh pompa.
  if ($("resetAllPumpCalibration")) {
    $("resetAllPumpCalibration").addEventListener(
      "click",
      () => {
        const confirmed = confirm(
          "Reset seluruh hasil kalibrasi lima pompa?"
        );

        if (!confirmed) return;

        pumpConfig = normalizePumpConfig({});

        saveLocal(PUMP_KEY, pumpConfig);

        renderPumps();

        toast(
          "Seluruh kalibrasi pompa berhasil direset."
        );
      }
    );
  }
}


/* =====================================================
   27. CHART.JS
===================================================== */

function initChart() {
  if (!$("sensorChart")) return;

  if (typeof Chart === "undefined") {
    console.warn("Chart.js tidak tersedia.");
    return;
  }

  const ctx = $("sensorChart").getContext("2d");

  chart = new Chart(ctx, {
    type: "line",

    data: {
      labels: history.labels,

      datasets: [{
        label: "pH",
        data: history.ph,
        borderColor: "#258568",
        backgroundColor: "rgba(37,133,104,.08)",
        fill: true,
        tension: 0.35,
        pointRadius: 2,
        borderWidth: 2
      }]
    },

    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,

      plugins: {
        legend: {
          display: false
        }
      },

      scales: {
        x: {
          grid: {
            display: false
          },
          ticks: {
            maxTicksLimit: 7,
            color: "#9aa59f",
            font: {
              size: 9
            }
          }
        },

        y: {
          grid: {
            color: "#eef2ef"
          },
          ticks: {
            color: "#9aa59f",
            font: {
              size: 9
            }
          }
        }
      }
    }
  });
}

function updateChart() {
  if (!chart || !$("chartMetric")) return;

  const key = $("chartMetric").value;

  chart.data.labels = history.labels;
  chart.data.datasets[0].data = history[key];

  chart.data.datasets[0].label =
    metrics.find(m => m.key === key).label;

  chart.update("none");
}


/* =====================================================
   28. CLOCK & HEARTBEAT
===================================================== */

function tickClock() {
  if ($("clock")) {
    $("clock").textContent =
      new Date().toLocaleTimeString("id-ID");
  }
}

setInterval(() => {
  tickClock();

  if (
    lastHeartbeat &&
    Date.now() - lastHeartbeat > 15000 &&
    deviceOnline
  ) {
    deviceOnline = false;
    updateConnectionUI();
  }
}, 1000);


/* =====================================================
   SUPABASE DATABASE + HISTORY EXPORT
===================================================== */
const SUPABASE_STORAGE_KEY = "hydroponic_supabase_config_v1";
let supabaseSettings = { url: "", key: "", table: "sensor_hourly" };
let supabaseRows = [];

function supabaseStatus(message) {
  const el = $("supabaseStatus");
  if (el) el.textContent = message;
}

function normalizedSupabaseUrl() {
  return String(supabaseSettings.url || "").trim().replace(/\/+$/, "");
}

function initializeSupabaseIntegration() {
  const saved = readStorage(SUPABASE_STORAGE_KEY, {});
  supabaseSettings = { ...supabaseSettings, ...saved };
  if ($("supabaseUrl")) $("supabaseUrl").value = supabaseSettings.url || "";
  if ($("supabaseKey")) $("supabaseKey").value = supabaseSettings.key || "";
  if ($("supabaseTable")) $("supabaseTable").value = supabaseSettings.table || "sensor_hourly";
  supabaseStatus(supabaseSettings.url && supabaseSettings.key ? "Konfigurasi tersimpan. Siap mengambil riwayat." : "Masukkan Project URL dan publishable/anon key.");

  $("supabaseForm")?.addEventListener("submit", event => {
    event.preventDefault();
    const url = $("supabaseUrl").value.trim();
    const key = $("supabaseKey").value.trim();
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url.replace(/\/+$/, ""))) {
      supabaseStatus("Project URL tidak valid. Contoh: https://project-id.supabase.co");
      return;
    }
    if (key.length < 20 || /service_role|secret/i.test(key)) {
      supabaseStatus("Key tidak valid atau berbahaya. Gunakan anon/public key, bukan service_role.");
      return;
    }
    supabaseSettings = { url: url.replace(/\/+$/, ""), key, table: "sensor_hourly" };
    saveLocal(SUPABASE_STORAGE_KEY, supabaseSettings);
    supabaseStatus("Konfigurasi tersimpan di browser ini. Pastikan URL dan key yang sama sudah dimasukkan ke firmware ESP32.");
    toast("Konfigurasi Supabase disimpan.");
  });

  $("testSupabase")?.addEventListener("click", () => loadSupabaseHistory(true));
  $("loadSupabaseHistory")?.addEventListener("click", () => loadSupabaseHistory(false));
  $("exportSupabaseCsv")?.addEventListener("click", () => exportSupabaseData("csv"));
  $("exportSupabaseXlsx")?.addEventListener("click", () => exportSupabaseData("xlsx"));
}

function supabaseHeaders() {
  return { apikey: supabaseSettings.key };
}

async function loadSupabaseHistory(testOnly = false) {
  if (!normalizedSupabaseUrl() || !supabaseSettings.key) {
    supabaseStatus("Konfigurasikan Supabase terlebih dahulu.");
    return;
  }
  const start = $("historyStart")?.value;
  const end = $("historyEnd")?.value;
  const params = new URLSearchParams({ select: "*", order: "period_start.desc", limit: "1000" });
  if (start) params.set("period_start", `gte.${start}T00:00:00+07:00`);
  if (end) params.set("and", `(period_start.lte.${end}T23:59:59+07:00)`);
  const baseUrl = `${normalizedSupabaseUrl()}/rest/v1/${encodeURIComponent(supabaseSettings.table)}?${params.toString()}`;
  supabaseStatus("Menghubungkan ke Supabase...");
  try {
    const rows = [];
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      const response = await fetch(baseUrl, {
        headers: { ...supabaseHeaders(), Accept: "application/json", Range: `${offset}-${offset + pageSize - 1}` }
      });
      const body = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.slice(0, 300)}`);
      const page = JSON.parse(body);
      if (!Array.isArray(page)) throw new Error("Respons Supabase bukan array data.");
      rows.push(...page);
      if (page.length < pageSize) break;
    }
    supabaseRows = rows;
    renderSupabaseHistory(rows);
    if ($("supabaseRowCount")) $("supabaseRowCount").textContent = String(rows.length);
    if ($("supabaseLastSync")) $("supabaseLastSync").textContent = new Date().toLocaleString("id-ID");
    supabaseStatus(testOnly ? "Koneksi berhasil dan tabel dapat dibaca." : `Berhasil memuat ${rows.length} baris.`);
    if (!testOnly) toast(`Riwayat Supabase dimuat: ${rows.length} baris.`);
  } catch (error) {
    console.error("Supabase history error:", error);
    supabaseStatus(`Gagal mengambil data: ${error.message}`);
    toast("Gagal mengakses Supabase. Periksa URL, key, tabel, dan kebijakan RLS.");
  }
}

function renderSupabaseHistory(rows) {
  const host = $("supabaseHistoryTable");
  if (!host) return;
  if (!rows.length) { host.innerHTML = '<p class="muted">Tidak ada data pada rentang tanggal ini.</p>'; return; }
  const cols = ["period_start", "sample_count", "data_status", "ph_avg", "tds_avg", "water_temp_avg", "air_temp_avg", "humidity_avg"];
  const labels = ["Waktu", "Sampel", "Status", "pH rata-rata", "TDS rata-rata", "Suhu air", "Suhu udara", "Kelembapan"];
  const esc = value => String(value ?? "-").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  host.innerHTML = `<table class="data-table"><thead><tr>${labels.map(x => `<th>${x}</th>`).join("")}</tr></thead><tbody>${rows.map(row => `<tr>${cols.map(col => `<td>${esc(row[col])}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

function exportSupabaseData(format) {
  if (!supabaseRows.length) {
    supabaseStatus("Muat riwayat terlebih dahulu sebelum ekspor.");
    toast("Belum ada data untuk diekspor.");
    return;
  }
  const rows = supabaseRows.slice().reverse();
  const filename = `hidroponik_sensor_${new Date().toISOString().slice(0,10)}`;
  if (format === "xlsx") {
    if (typeof XLSX === "undefined") { toast("Library Excel tidak tersedia. Gunakan ekspor CSV."); return; }
    const worksheet = XLSX.utils.json_to_sheet(rows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, "Sensor Hourly");
    XLSX.writeFile(workbook, `${filename}.xlsx`);
  } else {
    const columns = Object.keys(rows[0]);
    const quote = value => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const csv = [columns.map(quote).join(","), ...rows.map(row => columns.map(col => quote(row[col])).join(","))].join("\r\n");
    const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob); link.download = `${filename}.csv`;
    document.body.appendChild(link); link.click(); link.remove(); URL.revokeObjectURL(link.href);
  }
}


/* =====================================================
   29. APPLICATION INITIALIZATION
===================================================== */

function initializeApplication() {

  // Membuat halaman pompa jika belum ada di HTML.
  createPumpPageIfMissing();

  // Navigasi
  initializeNavigation();

  // Pengaturan MQTT
  loadSettings();
  initializeMQTTSettings();

  // Integrasi Supabase untuk riwayat dan ekspor data
  initializeSupabaseIntegration();

  // Dashboard
  renderThresholds();
  renderSensors();
  renderActuators();

  // Mode operasi
  initializeMode();

  // Threshold
  initializeThresholds();

  // Kalibrasi sensor
  updateCalibrationSummary();
  initializeSensorCalibration();

  // Kalibrasi pompa
  initializePumpCalibration();

  // Grafik
  initChart();

  if ($("chartMetric")) {
    $("chartMetric").addEventListener("change", updateChart);
  }

  // Jam dan status
  tickClock();
  updateConnectionUI();

  // Auto-connect
  if (config.brokerUrl) {
    connectMQTT();
  }

  console.log("Hydroponic Monitor initialized successfully.");
}

initializeApplication();


/* =====================================================
   END OF APPLICATION
===================================================== */
