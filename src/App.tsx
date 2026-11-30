/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useMemo } from 'react';
import { 
  Plus, 
  Settings, 
  Droplets, 
  Camera, 
  AlertCircle, 
  CheckCircle2, 
  Activity, 
  RefreshCcw,
  Thermometer,
  CloudRain,
  BrainCircuit,
  Zap,
  Leaf
} from 'lucide-react';
import { 
  LineChart, 
  Line, 
  XAxis, 
  YAxis, 
  CartesianGrid, 
  Tooltip, 
  ResponsiveContainer,
  AreaChart,
  Area
} from 'recharts';
import { motion, AnimatePresence } from 'motion/react';
import ReactMarkdown from 'react-markdown';
import { initializeApp } from 'firebase/app';
import { getFirestore as getClientFirestore, collection, query, orderBy, limit, onSnapshot, doc, getDocFromServer } from 'firebase/firestore';

// Initialize Firebase Client
const configs = (import.meta as any).glob('../firebase-applet-config.json', { eager: true, import: 'default' });
const firebaseConfig = configs['../firebase-applet-config.json'] || {};

const config = {
  apiKey: (import.meta as any).env.VITE_FIREBASE_API_KEY || firebaseConfig.apiKey,
  authDomain: (import.meta as any).env.VITE_FIREBASE_AUTH_DOMAIN || firebaseConfig.authDomain,
  projectId: (import.meta as any).env.VITE_FIREBASE_PROJECT_ID || firebaseConfig.projectId,
  storageBucket: (import.meta as any).env.VITE_FIREBASE_STORAGE_BUCKET || firebaseConfig.storageBucket,
  messagingSenderId: (import.meta as any).env.VITE_FIREBASE_MESSAGING_SENDER_ID || firebaseConfig.messagingSenderId,
  appId: (import.meta as any).env.VITE_FIREBASE_APP_ID || firebaseConfig.appId,
};

const app = initializeApp(config);
const databaseId = (import.meta as any).env.VITE_FIREBASE_DATABASE_ID || firebaseConfig.firestoreDatabaseId || '(default)';
const clientDb = getClientFirestore(app, databaseId);

// Constants for health mapping
const MOISTURE_THRESHOLDS = {
  CRITICAL_LOW: 20,
  OPTIMAL_MIN: 40,
  OPTIMAL_MAX: 70,
  CRITICAL_HIGH: 90
};

// Details the robot sends with each photo (soil status, watering, pump time)
const META_KEYS = ['plant', 'soilStatus', 'soilRaw', 'watered', 'wateringRounds', 'pumpSeconds'] as const;
function pickMeta(d: any) {
  const m: any = {};
  for (const k of META_KEYS) if (d && d[k] !== undefined && d[k] !== null) m[k] = d[k];
  return Object.keys(m).length ? m : null;
}
const SOIL_STYLE: Record<string, string> = {
  DRY: 'text-orange-400 border-orange-400/30 bg-orange-400/10',
  DAMP: 'text-accent-green border-accent-green/30 bg-accent-green/10',
  WET: 'text-sky-400 border-sky-400/30 bg-sky-400/10',
};

interface SensorReading {
  timestamp: number;
  moisture: number;
}

export default function App() {
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const [aiReport, setAiReport] = useState<string | null>(null);
  const [healthScore, setHealthScore] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [remoteImage, setRemoteImage] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [history, setHistory] = useState<any[]>([]);
  const [meta, setMeta] = useState<any | null>(null);
  const lastAnalyzedRef = useRef<number | null>(null);
  // TEMPORARY: used only to test Gemini with a local sample photo.
  const sampleFileInputRef = useRef<HTMLInputElement>(null);

  // Connection health check for Firestore
  useEffect(() => {
    const testConnection = async () => {
      try {
        await getDocFromServer(doc(clientDb, 'snapshots', 'ping'));
      } catch (err: any) {
        if (err.message.includes('permission-denied')) {
          console.warn("Firestore access restricted by rules (expected if 'ping' doesn't exist).");
        }
      }
    };
    testConnection();
  }, []);

  // Real-time history listener
  useEffect(() => {
    const q = query(collection(clientDb, 'snapshots'), orderBy('timestamp', 'desc'), limit(5));
    const unsubscribe = onSnapshot(q, (snapshot) => {
      const data = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as any[];
      setHistory(data);

      if (data.length > 0) {
        const latest = data[0];
        
        // Use a functional update or closure-safe check? 
        // We need to know if this is a NEW uplink compared to what we have in STATE.
        setLastUpdated(prev => {
          if (!prev || latest.timestamp > prev) {
            // It's a brand new upload!
            setRemoteImage(latest.image);
            // Clear current analysis so the analyzer triggers for the new image
            setHealthScore(latest.score ?? null);
            setAiReport(latest.analysis ?? null);
            setMeta(pickMeta(latest));
            return latest.timestamp;
          } else if (latest.timestamp === prev) {
            // It's an update to the CURRENT snapshot (e.g. analysis results saved to DB)
            if (latest.score !== undefined) setHealthScore(latest.score);
            if (latest.analysis !== undefined) setAiReport(latest.analysis);
            if (pickMeta(latest)) setMeta(pickMeta(latest));
            return prev;
          }
          return prev;
        });
      }
    }, (err) => {
      console.error("Firestore history listener error:", err);
    });
    return () => unsubscribe();
  }, []);

  const fetchLatestImage = async () => {
    try {
      const res = await fetch('/api/latest-image');
      if (res.ok) {
        const data = await res.json();
        setRemoteImage(data.image);
        setLastUpdated(data.timestamp);
        if (data.score !== undefined) setHealthScore(data.score);
        if (data.analysis !== undefined) setAiReport(data.analysis);
        // Keep watering details visible when the latest snapshot is loaded by polling.
        setMeta(pickMeta(data));
      }
    } catch (err) {
      // Background fetch failure is fine
    }
  };

  useEffect(() => {
    fetchLatestImage();
    const interval = setInterval(() => {
      fetchLatestImage();
    }, 30000); // Check every 30s
    return () => clearInterval(interval);
  }, []);

  const analyzePlant = async (image: string) => {
    setIsAnalyzing(true);
    setError(null);
    // Don't clear aiReport here immediately, as we might already have it from the snapshot
    // But if we're explicitly starting a fresh analysis (aiReport is null), that's fine.

    try {
      // Gemini runs on the server (api/analyze), so no API key is exposed in the browser.
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image }),
      });
      if (!response.ok) {
        let msg = 'AI analysis failed (' + response.status + ').';
        try { const j = await response.json(); if (j.error) msg = j.error; } catch {}
        throw new Error(msg);
      }
      const result = await response.json();
      const text: string = typeof result.analysis === 'string' ? result.analysis : '';

      // Display Gemini's result in the dashboard.
      // Do not send UPLOAD_SECRET from the browser: secrets must stay server-side.
      const data = { score: result.score ?? null, analysis: text };
      setHealthScore(data.score);
      setAiReport(data.analysis);
    } catch (err: any) {
      setError(err.message || "AI Analysis failed.");
    } finally {
      setIsAnalyzing(false);
    }
  };

  // TEMPORARY TEST: analyze a local JPEG without sending it to the robot upload route
  // or saving it to Firestore. Remove this handler and its button after testing.
  const handleSampleImageChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    if (file.type !== 'image/jpeg') {
      setError('Please choose a JPEG (.jpg or .jpeg) image.');
      return;
    }

    if (file.size > 2 * 1024 * 1024) {
      setError('Please choose a JPEG image smaller than 2 MB.');
      return;
    }

    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      const image = dataUrl.split(',')[1];
      if (!image) {
        setError('Could not read the selected image.');
        return;
      }

      const sampleTimestamp = Date.now();
      // Mark this timestamp as handled so the automatic effect does not
      // send the same sample to Gemini a second time.
      lastAnalyzedRef.current = sampleTimestamp;
      setRemoteImage(image);
      setLastUpdated(sampleTimestamp);
      setMeta(null);
      setHealthScore(null);
      setAiReport(null);
      await analyzePlant(image);
    };
    reader.onerror = () => setError('Could not read the selected image.');
    reader.readAsDataURL(file);
  };

  // Trigger analysis when a new image is detected that HAS NO analysis yet
  useEffect(() => {
    if (remoteImage && lastUpdated && lastUpdated !== lastAnalyzedRef.current) {
      // If the incoming snapshot doesn't have a report, we trigger AI
      if (!aiReport && !isAnalyzing) {
        lastAnalyzedRef.current = lastUpdated;
        analyzePlant(remoteImage);
      } else if (aiReport) {
        // If snapshot ALREADY had a report, we just record that we've seen this one
        lastAnalyzedRef.current = lastUpdated;
      }
    }
  }, [remoteImage, lastUpdated, aiReport, isAnalyzing]);

  return (
    <div className="min-h-screen bg-[#050a08] text-white font-sans selection:bg-accent-green selection:text-black flex flex-col p-6 md:p-10 overflow-y-auto">
      {/* Top Navigation / Status Header */}
      <header className="relative z-10 flex justify-between items-start mb-8 w-full shrink-0 bg-black/40 backdrop-blur-md p-4 rounded-2xl border border-white/5 shadow-2xl">
        <div className="flex items-center gap-3">
          <Leaf className="text-accent-green" size={24} />
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-white drop-shadow-md">
              AI Plant Review
            </h1>
            <p className="text-[11px] text-accent-green font-mono uppercase tracking-[2px] mt-0.5">
              {lastUpdated ? new Date(lastUpdated).toLocaleString() : 'Awaiting Uplink...'}
            </p>
          </div>
        </div>
        
        <div className="flex items-center gap-3 md:gap-6">
          {/* TEMPORARY SAMPLE-IMAGE TEST CONTROL. Remove after testing. */}
          <input
            ref={sampleFileInputRef}
            type="file"
            accept="image/jpeg,.jpg,.jpeg"
            className="hidden"
            onChange={handleSampleImageChange}
          />
          <button
            type="button"
            onClick={() => sampleFileInputRef.current?.click()}
            disabled={isAnalyzing}
            className="px-3 py-2 rounded-xl border border-accent-green/30 bg-accent-green/10 text-accent-green text-[10px] uppercase tracking-wider hover:bg-accent-green/20 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Upload Sample Image
          </button>
          <div className="flex items-center gap-2 px-3.5 py-1.5 bg-accent-green/5 border border-accent-green/20 rounded-full text-[10px] uppercase tracking-wider text-accent-green">
            <div className={`w-1.5 h-1.5 bg-accent-green rounded-full ${isAnalyzing ? 'animate-ping' : 'animate-pulse'} shadow-[0_0_8px_currentColor]`} />
            {isAnalyzing ? 'Analyzing Morphology...' : 'System Monitor Active'}
          </div>
        </div>
      </header>

      <main className="flex-1 grid grid-cols-1 lg:grid-cols-2 gap-8 min-h-0">
        {/* Left Column: Visual Viewport */}
        <section className="flex flex-col gap-6 min-h-0 min-w-0 items-center justify-start">
          <div className="relative w-full aspect-[3/4] lg:aspect-square bg-black/40 rounded-[32px] border border-glass-border overflow-hidden shadow-2xl flex items-center justify-center mt-2">
            {remoteImage ? (
              <img 
                src={`data:image/jpeg;base64,${remoteImage}`} 
                className="w-full h-full object-cover"
                alt="Latest Plant Snapshot"
              />
            ) : (
              <div className="absolute inset-0 flex flex-col items-center justify-center opacity-20 bg-gradient-to-br from-[#132a1d] to-[#09170f]">
                <Camera size={64} strokeWidth={1} />
                <span className="mt-4 uppercase tracking-[0.2em] text-sm font-light">Waiting for Image Uplink...</span>
              </div>
            )}
            
            {/* Visual Overlays */}
            <div className="absolute inset-0 pointer-events-none border-[12px] border-black/40" />

            {/* Overlay Metadata */}
            <div className="absolute bottom-6 left-6 pointer-events-none">
              <div className="bg-black/80 backdrop-blur-xl border border-white/10 px-3 py-1.5 rounded-lg text-[9px] font-mono text-accent-green shadow-xl">
                CAM_01 // SOURCE: R-PI_UPLINK
              </div>
            </div>
          </div>
        </section>

        {/* Right Column: Diagnostics (Sidebar) */}
        <aside className="flex flex-col gap-6">
          {/* Watering Report Card */}
          <div className="glass-card">
            <div className="flex items-center justify-between mb-4">
              <p className="text-[11px] uppercase tracking-[1.5px] text-text-dim">Watering Report</p>
              <Droplets size={14} className="text-accent-green opacity-60" />
            </div>
            {meta ? (
              <div className="grid grid-cols-2 gap-x-6 gap-y-4 text-sm">
                {meta.plant !== undefined && (
                  <div>
                    <p className="text-[10px] uppercase tracking-wider text-white/40">Plant</p>
                    <p className="text-lg font-light">{meta.plant}</p>
                  </div>
                )}
                <div>
                  <p className="text-[10px] uppercase tracking-wider text-white/40">
                    {meta.watered ? 'Watered at' : 'Checked at'}
                  </p>
                  <p className="text-lg font-light">
                    {lastUpdated ? new Date(lastUpdated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '--'}
                    <span className="text-xs text-white/40 ml-2">{lastUpdated ? new Date(lastUpdated).toLocaleDateString() : ''}</span>
                  </p>
                </div>
                <div>
                  <p className="text-[10px] uppercase tracking-wider text-white/40">Soil when found</p>
                  <span className={`inline-block mt-1 px-3 py-0.5 rounded-full border text-xs font-medium tracking-wider ${SOIL_STYLE[meta.soilStatus] || 'text-white/60 border-white/10 bg-white/5'}`}>
                    {meta.soilStatus || 'UNKNOWN'}
                  </span>
                </div>
                <div>
                  <p className="text-[10px] uppercase tracking-wider text-white/40">Result</p>
                  {meta.watered === true ? (
                    <p className="text-lg font-light text-accent-green">
                      Watered{typeof meta.pumpSeconds === 'number' ? ` for ${meta.pumpSeconds.toFixed(1)} s` : ''}
                    </p>
                  ) : meta.watered === false ? (
                    <p className="text-lg font-light text-white/80">Already good, no water needed</p>
                  ) : (
                    <p className="text-lg font-light text-white/40">--</p>
                  )}
                  {meta.watered === true && meta.wateringRounds !== undefined && (
                    <p className="text-[10px] text-white/40 mt-0.5">{meta.wateringRounds} round(s)</p>
                  )}
                </div>
              </div>
            ) : (
              <p className="text-xs text-white/40">No watering details for this snapshot.</p>
            )}
          </div>

          {/* Health Score Card */}
          <div className="glass-card">
            <p className="text-[11px] uppercase tracking-[1.5px] text-text-dim mb-4">Vitality Score</p>
            <div className="flex items-center gap-8">
              <div className="relative w-28 h-28 flex items-center justify-center">
                <svg className="w-full h-full transform -rotate-90">
                  <circle
                    cx="56"
                    cy="56"
                    r="48"
                    stroke="currentColor"
                    strokeWidth="5"
                    fill="transparent"
                    className="text-white/5"
                  />
                  <motion.circle
                    cx="56"
                    cy="56"
                    r="48"
                    stroke="currentColor"
                    strokeWidth="5"
                    fill="transparent"
                    strokeDasharray={301.6}
                    initial={{ strokeDashoffset: 301.6 }}
                    animate={{ strokeDashoffset: 301.6 - (301.6 * (healthScore || 0)) / 100 }}
                    className="text-accent-green"
                  />
                </svg>
                <span className="absolute text-3xl font-light">{healthScore || '--'}</span>
              </div>
              <div className="space-y-1">
                <p className={`text-lg font-medium ${healthScore && healthScore > 70 ? 'text-accent-green' : 'text-orange-400'}`}>
                  {healthScore ? (healthScore > 80 ? 'Optimal Condition' : healthScore > 60 ? 'Stable Growth' : 'Attention Required') : 'Analysis Pending'}
                </p>
                <p className="text-xs text-text-dim leading-relaxed max-w-[200px]">
                  Visual assessment of morphology, color balance, and leaf texture.
                </p>
              </div>
            </div>
          </div>

          <div className="glass-card flex flex-col min-h-[400px] lg:flex-1">
            <div className="flex items-center justify-between mb-6 border-b border-white/5 pb-4">
              <p className="text-[11px] uppercase tracking-[1.5px] text-text-dim">Botanical Analysis</p>
              <Zap size={14} className={isAnalyzing ? "text-accent-green animate-pulse" : "text-accent-green opacity-30"} />
            </div>
            
            <div className="flex-1 overflow-y-auto pr-4 custom-scrollbar">
              <AnimatePresence mode="wait">
                {isAnalyzing ? (
                  <motion.div 
                    key="analyzing"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="space-y-6 pt-4"
                  >
                    {[1, 2, 3, 4].map(i => (
                      <div key={i} className="h-6 bg-white/5 animate-pulse rounded w-full" style={{ animationDelay: `${i * 150}ms` }} />
                    ))}
                  </motion.div>
                ) : aiReport ? (
                  <motion.div 
                    key="report"
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="text-xl prose prose-invert prose-xl max-w-none text-white/90 prose-p:leading-relaxed prose-p:my-6 prose-strong:text-accent-green prose-strong:font-bold prose-headings:text-white prose-headings:font-light prose-headings:tracking-tight border-l-4 border-accent-green/40 pl-8 py-2"
                  >
                    <ReactMarkdown>{aiReport}</ReactMarkdown>
                  </motion.div>
                ) : (
                  <motion.div 
                    key="empty"
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit={{ opacity: 0 }}
                    className="p-4 bg-white/5 rounded-2xl border border-white/5"
                  >
                    <p className="text-xs font-light text-white/60 leading-relaxed text-center">
                      Ready for the next uplink.
                    </p>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>
        </aside>
      </main>

      {/* History Section */}
      <section className="mt-12 w-full">
        <h2 className="text-[11px] uppercase tracking-[1.5px] text-text-dim mb-6 flex items-center gap-2">
          <Activity size={12} className="text-accent-green" />
          Snapshot History (Last 5)
        </h2>
        
        <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
          {history.length > 0 ? history.map((item, idx) => (
            <motion.div 
              key={item.id}
              initial={{ opacity: 0, scale: 0.9 }}
              animate={{ opacity: 1, scale: 1 }}
              transition={{ delay: idx * 0.1 }}
              className="glass-card !p-3 group cursor-pointer hover:border-accent-green/30 transition-colors"
              onClick={() => {
                setRemoteImage(item.image);
                setLastUpdated(item.timestamp);
                setHealthScore(item.score);
                setAiReport(item.analysis);
                setMeta(pickMeta(item));
              }}
            >
              <div className="relative aspect-square rounded-2xl overflow-hidden mb-3">
                <img 
                  src={`data:image/jpeg;base64,${item.image}`} 
                  className="w-full h-full object-cover transition-transform group-hover:scale-110" 
                  alt={`History ${idx}`}
                />
                <div className="absolute inset-0 bg-black/40 group-hover:bg-transparent transition-colors" />
              </div>
              <p className="text-[10px] font-mono text-white/40 group-hover:text-accent-green transition-colors">
                {new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
              </p>
              <p className="text-[9px] text-white/20 mt-0.5">
                {new Date(item.timestamp).toLocaleDateString()}
              </p>
              {item.soilStatus && (
                <p className="text-[9px] mt-1 text-white/50">
                  {item.plant ? item.plant + ' · ' : ''}{item.soilStatus} · {item.watered === true ? 'watered' : item.watered === false ? 'already good' : 'not recorded'}
                </p>
              )}
              {item.watered === true && (
                <p className="text-[9px] mt-1 text-white/40">
                  {typeof item.pumpSeconds === 'number' ? `${item.pumpSeconds.toFixed(1)} sec` : ''}
                  {item.wateringRounds !== undefined ? ` · ${item.wateringRounds} round(s)` : ''}
                </p>
              )}
            </motion.div>
          )) : (
            [1, 2, 3, 4, 5].map(i => (
              <div key={i} className="glass-card !p-3 animate-pulse">
                <div className="aspect-square bg-white/5 rounded-2xl mb-3" />
                <div className="h-2 bg-white/5 rounded w-1/2" />
              </div>
            ))
          )}
        </div>
      </section>

      <style>{`
        .glass-card {
          background: rgba(255, 255, 255, 0.03);
          backdrop-filter: blur(20px);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 32px;
          padding: 24px;
          box-shadow: 0 8px 32px 0 rgba(0, 0, 0, 0.37);
        }
        .custom-scrollbar::-webkit-scrollbar { width: 4px; }
        .custom-scrollbar::-webkit-scrollbar-track { background: transparent; }
        .custom-scrollbar::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 10px; }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover { background: rgba(74, 222, 128, 0.4); }
      `}</style>

      {/* Global Alerts */}
      <AnimatePresence>
        {error && (
          <motion.div 
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 20 }}
            className="fixed bottom-10 left-10 p-4 border border-alert-red bg-alert-red/10 backdrop-blur-md rounded-2xl flex items-center gap-3 text-alert-red font-medium text-xs z-50 uppercase tracking-widest shadow-2xl"
          >
            <AlertCircle size={16} />
            {error}
            <button onClick={() => setError(null)} className="ml-4 opacity-50 hover:opacity-100 px-2 leading-none">×</button>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
