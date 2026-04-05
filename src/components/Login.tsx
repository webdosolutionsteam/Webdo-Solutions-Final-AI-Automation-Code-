import React, { useState } from 'react';
import { MessageSquare, Lock, User, Loader2 } from 'lucide-react';
import { motion } from 'motion/react';

interface LoginProps {
  onLogin: (token: string) => void;
}

export default function Login({ onLogin }: LoginProps) {
  const [mode, setMode] = useState<'login' | 'forgot'>('login');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [pin, setPin] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [validationErrors, setValidationErrors] = useState<Record<string, string>>({});

  const validateForm = () => {
    const errors: Record<string, string> = {};
    if (!username.trim()) errors.username = 'Username is required';
    if (mode === 'login') {
      if (!password.trim()) errors.password = 'Password is required';
    } else {
      if (!pin.trim()) errors.pin = 'Security pin is required';
      if (!newPassword.trim()) errors.newPassword = 'New password is required';
    }
    setValidationErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateForm()) return;
    setIsLoading(true);
    setError('');
    setSuccess('');

    const endpoint = mode === 'login' ? '/api/auth/login' : '/api/auth/reset-password';
    const body = mode === 'login' 
      ? { username, password } 
      : { username, pin, newPassword };

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      const data = await response.json();

      if (response.ok) {
        if (mode === 'login') {
          onLogin(data.token);
        } else {
          setSuccess('Password reset successfully. You can now sign in.');
          setMode('login');
          setPin('');
          setNewPassword('');
        }
      } else {
        setError(data.error || 'Authentication failed');
      }
    } catch (err) {
      setError('Connection error');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 flex items-center justify-center p-4">
      <motion.div 
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        className="max-w-md w-full bg-white rounded-3xl shadow-xl shadow-gray-200/50 p-8 border border-gray-100"
      >
        <div className="text-center mb-8">
          <div className="w-16 h-16 bg-primary/10 rounded-2xl flex items-center justify-center mx-auto mb-4">
            <MessageSquare className="w-8 h-8 text-primary" />
          </div>
          <h1 className="text-2xl font-black text-gray-900 uppercase tracking-tighter">
            Geeks Genics
          </h1>
          <p className="text-gray-500 text-[10px] font-black uppercase tracking-widest mt-1">
            {mode === 'login' ? 'Welcome Back' : 'Reset Password'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1">
            <label className="text-xs font-bold text-gray-400 uppercase tracking-wider flex items-center gap-2">
              <User className="w-3 h-3" /> Username
            </label>
            <input
              type="text"
              className={`w-full bg-gray-50 border ${validationErrors.username ? 'border-red-500' : 'border-gray-200'} rounded-xl p-3 text-sm focus:ring-2 focus:ring-primary/20 focus:border-primary outline-none transition-all`}
              placeholder="admin"
              value={username}
              onChange={(e) => {
                setUsername(e.target.value);
                if (validationErrors.username) setValidationErrors(prev => {
                  const next = { ...prev };
                  delete next.username;
                  return next;
                });
              }}
            />
            {validationErrors.username && <p className="text-[10px] text-red-500 font-bold">{validationErrors.username}</p>}
          </div>

          {mode === 'login' ? (
            <div className="space-y-1">
              <label className="text-xs font-bold text-gray-400 uppercase tracking-wider flex items-center gap-2">
                <Lock className="w-3 h-3" /> Password
              </label>
              <input
                type="password"
                className={`w-full bg-gray-50 border ${validationErrors.password ? 'border-red-500' : 'border-gray-200'} rounded-xl p-3 text-sm focus:ring-2 focus:ring-primary/20 focus:border-primary outline-none transition-all`}
                placeholder="••••••••"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                  if (validationErrors.password) setValidationErrors(prev => {
                    const next = { ...prev };
                    delete next.password;
                    return next;
                  });
                }}
              />
              {validationErrors.password && <p className="text-[10px] text-red-500 font-bold">{validationErrors.password}</p>}
            </div>
          ) : (
            <>
              <div className="space-y-1">
                <label className="text-xs font-bold text-gray-400 uppercase tracking-wider flex items-center gap-2">
                  <Lock className="w-3 h-3" /> Security Pin
                </label>
                <input
                  type="password"
                  className={`w-full bg-gray-50 border ${validationErrors.pin ? 'border-red-500' : 'border-gray-200'} rounded-xl p-3 text-sm focus:ring-2 focus:ring-primary/20 focus:border-primary outline-none transition-all`}
                  placeholder=""
                  value={pin}
                  onChange={(e) => {
                    setPin(e.target.value);
                    if (validationErrors.pin) setValidationErrors(prev => {
                      const next = { ...prev };
                      delete next.pin;
                      return next;
                    });
                  }}
                />
                {validationErrors.pin && <p className="text-[10px] text-red-500 font-bold">{validationErrors.pin}</p>}
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-gray-400 uppercase tracking-wider flex items-center gap-2">
                  <Lock className="w-3 h-3" /> New Password
                </label>
                <input
                  type="password"
                  className={`w-full bg-gray-50 border ${validationErrors.newPassword ? 'border-red-500' : 'border-gray-200'} rounded-xl p-3 text-sm focus:ring-2 focus:ring-primary/20 focus:border-primary outline-none transition-all`}
                  placeholder="••••••••"
                  value={newPassword}
                  onChange={(e) => {
                    setNewPassword(e.target.value);
                    if (validationErrors.newPassword) setValidationErrors(prev => {
                      const next = { ...prev };
                      delete next.newPassword;
                      return next;
                    });
                  }}
                />
                {validationErrors.newPassword && <p className="text-[10px] text-red-500 font-bold">{validationErrors.newPassword}</p>}
              </div>
            </>
          )}

          {error && (
            <p className="text-red-500 text-xs font-medium text-center">{error}</p>
          )}

          {success && (
            <p className="text-green-500 text-xs font-medium text-center">{success}</p>
          )}

          <button
            type="submit"
            disabled={isLoading}
            className="w-full py-4 bg-primary text-white font-bold uppercase tracking-widest text-xs rounded-xl shadow-lg shadow-primary/20 hover:bg-primary-hover active:scale-[0.98] transition-all flex items-center justify-center gap-2"
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              mode === 'login' ? 'Sign In' : 'Reset Password'
            )}
          </button>
        </form>

        <div className="mt-6 text-center">
          <button
            onClick={() => {
              setMode(mode === 'login' ? 'forgot' : 'login');
              setError('');
              setSuccess('');
              setValidationErrors({});
            }}
            className="text-xs font-bold text-primary hover:underline uppercase tracking-wider"
          >
            {mode === 'login' ? "Forgot Password?" : "Back to Sign In"}
          </button>
        </div>
      </motion.div>
    </div>
  );
}
