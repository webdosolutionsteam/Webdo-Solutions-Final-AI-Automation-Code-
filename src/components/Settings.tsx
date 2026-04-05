import React, { useState, useEffect } from 'react';
import { motion } from 'motion/react';
import { Save, Key, Trash2, AlertCircle, CheckCircle2, Loader2, RefreshCw, Coins } from 'lucide-react';
import { apiFetch } from '../lib/api';

interface ApiSetting {
  id: number;
  provider: string;
  api_key: string;
  status: string;
  is_active: number;
  credits_remaining: number;
}

const PROVIDERS = [
  { id: 'claude', name: 'Claude (Anthropic)' },
  { id: 'openai', name: 'OpenAI (GPT-4/3.5)' },
  { id: 'deepseek', name: 'Deepseek' },
  { id: 'chatgpt', name: 'ChatGPT Plus' },
  { id: 'rapidapi', name: 'RapidAPI Llama' },
  { id: 'other', name: 'Other API' }
];

export default function Settings() {
  const [settings, setSettings] = useState<ApiSetting[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'success' | 'error', text: string } | null>(null);
  const [newKeys, setNewKeys] = useState<Record<string, string>>({});

  useEffect(() => {
    fetchSettings();
  }, []);

  const fetchSettings = async () => {
    try {
      const data = await apiFetch('/api/settings');
      setSettings(data);
      const keys: Record<string, string> = {};
      data.forEach((s: ApiSetting) => {
        keys[s.provider] = s.api_key;
      });
      setNewKeys(keys);
    } catch (error) {
      console.error('Failed to fetch settings:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      const data = await apiFetch('/api/settings/refresh', { method: 'POST' });
      setSettings(data);
      setMessage({ type: 'success', text: 'All API statuses and credits updated!' });
    } catch (error) {
      setMessage({ type: 'error', text: 'Failed to refresh API statuses.' });
    } finally {
      setRefreshing(false);
    }
  };

  const handleSave = async (provider: string) => {
    const apiKey = newKeys[provider];
    if (!apiKey) return;

    setSaving(provider);
    setMessage(null);

    try {
      const response = await apiFetch('/api/settings', {
        method: 'POST',
        body: JSON.stringify({ provider, api_key: apiKey })
      });
      setMessage({ 
        type: 'success', 
        text: `API connected successfully! Initial credits: $${response.credits?.toFixed(2) || '0.00'}` 
      });
      fetchSettings();
    } catch (error: any) {
      setMessage({ type: 'error', text: error.message || `Failed to save ${provider} API key.` });
    } finally {
      setSaving(null);
    }
  };

  const handleDelete = async (provider: string) => {
    if (!confirm(`Are you sure you want to remove the ${provider} API key?`)) return;

    try {
      await apiFetch(`/api/settings/${provider}`, { method: 'DELETE' });
      setMessage({ type: 'success', text: `${provider} API key removed.` });
      fetchSettings();
      const updatedKeys = { ...newKeys };
      delete updatedKeys[provider];
      setNewKeys(updatedKeys);
    } catch (error) {
      setMessage({ type: 'error', text: `Failed to remove ${provider} API key.` });
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full">
        <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
      </div>
    );
  }

  return (
    <div className="p-6 max-w-4xl mx-auto">
      <div className="mb-8 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white mb-2">Settings</h1>
          <p className="text-gray-500 dark:text-gray-400">Configure your API keys and system preferences.</p>
        </div>
        <button
          onClick={handleRefresh}
          disabled={refreshing}
          className="flex items-center gap-2 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-200 dark:border-white/10 rounded-xl text-sm font-bold text-gray-700 dark:text-white hover:bg-gray-50 transition-all shadow-sm disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
          Refresh All
        </button>
      </div>

      <div className="space-y-6">
        <section className="glass-card p-6 rounded-2xl border border-white/20 dark:border-white/10">
          <div className="flex items-center gap-3 mb-6">
            <div className="p-2 bg-blue-500/10 rounded-lg">
              <Key className="w-5 h-5 text-blue-500" />
            </div>
            <div>
              <h2 className="text-lg font-semibold text-gray-900 dark:text-white">API Configurations</h2>
              <p className="text-sm text-gray-500">Add multiple keys for automatic failover.</p>
            </div>
          </div>

          {message && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              className={`mb-6 p-4 rounded-xl flex items-center gap-3 ${
                message.type === 'success' ? 'bg-green-500/10 text-green-500' : 'bg-red-500/10 text-red-500'
              }`}
            >
              {message.type === 'success' ? <CheckCircle2 className="w-5 h-5" /> : <AlertCircle className="w-5 h-5" />}
              <span className="text-sm font-medium">{message.text}</span>
            </motion.div>
          )}

          <div className="grid gap-6">
            {PROVIDERS.map((provider) => {
              const setting = settings.find(s => s.provider === provider.id);
              const isSaving = saving === provider.id;

              return (
                <div key={provider.id} className="flex flex-col gap-3 p-4 rounded-xl bg-gray-50 dark:bg-white/5 border border-gray-100 dark:border-white/10">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <label className="text-sm font-semibold text-gray-700 dark:text-gray-300">
                        {provider.name}
                      </label>
                      {setting && (
                        <div className="flex items-center gap-1.5 px-2 py-0.5 bg-blue-500/10 text-blue-500 rounded-full">
                          <Coins className="w-3 h-3" />
                          <span className="text-[10px] font-bold">${setting.credits_remaining.toFixed(2)}</span>
                        </div>
                      )}
                    </div>
                    {setting && (
                      <span className={`text-[10px] px-2 py-0.5 rounded-full font-bold uppercase tracking-wider ${
                        setting.status === 'active' ? 'bg-green-500/10 text-green-500' : 'bg-red-500/10 text-red-500'
                      }`}>
                        {setting.status}
                      </span>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      value={newKeys[provider.id] || ''}
                      onChange={(e) => setNewKeys({ ...newKeys, [provider.id]: e.target.value })}
                      placeholder={`Enter ${provider.name} API Key`}
                      className="flex-1 px-4 py-2 rounded-lg bg-white dark:bg-gray-900 border border-gray-200 dark:border-white/10 focus:ring-2 focus:ring-blue-500 outline-none text-sm"
                    />
                    <button
                      onClick={() => handleSave(provider.id)}
                      disabled={isSaving || !newKeys[provider.id]}
                      className="px-4 py-2 bg-blue-500 hover:bg-blue-600 disabled:opacity-50 text-white rounded-lg transition-colors flex items-center gap-2 text-sm font-medium"
                    >
                      {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                      Save
                    </button>
                    {setting && (
                      <button
                        onClick={() => handleDelete(provider.id)}
                        className="p-2 text-gray-400 hover:text-red-500 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        <section className="glass-card p-6 rounded-2xl border border-white/20 dark:border-white/10">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white mb-4">System Information</h2>
          <div className="grid grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-gray-50 dark:bg-white/5 border border-gray-100 dark:border-white/10">
              <p className="text-xs text-gray-500 mb-1">Failover Logic</p>
              <p className="text-sm font-medium text-gray-900 dark:text-white">Enabled (Sequential)</p>
            </div>
            <div className="p-4 rounded-xl bg-gray-50 dark:bg-white/5 border border-gray-100 dark:border-white/10">
              <p className="text-xs text-gray-500 mb-1">Default Model</p>
              <p className="text-sm font-medium text-gray-900 dark:text-white">Gemini Flash (Built-in)</p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
