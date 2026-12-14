import React, { useState } from 'react';
import { Eye, EyeOff, Check, X } from 'lucide-react';

export interface PasswordValidation {
  minLength: boolean;
  hasUpper: boolean;
  hasLower: boolean;
  hasDigit: boolean;
  hasSymbol: boolean;
  score: number;
  isValid: boolean;
  label: string;
}

export function evaluatePasswordStrength(password: string): PasswordValidation {
  const pw = String(password || '');
  const minLength = pw.length >= 10 && pw.length <= 128;
  const hasUpper = /[A-Z]/.test(pw);
  const hasLower = /[a-z]/.test(pw);
  const hasDigit = /\d/.test(pw);
  const hasSymbol = /[^A-Za-z0-9]/.test(pw);

  let score = 0;
  if (minLength) score++;
  if (hasUpper) score++;
  if (hasLower) score++;
  if (hasDigit) score++;
  if (hasSymbol) score++;
  if (pw.length >= 14) score = Math.min(5, score + 1);

  const isValid = minLength && hasUpper && hasLower && hasDigit && hasSymbol;
  const label =
    !pw ? 'Enter a password' :
    score <= 2 ? 'Weak' :
    score === 3 ? 'Fair' :
    score === 4 ? 'Good' : 'Strong';

  return { minLength, hasUpper, hasLower, hasDigit, hasSymbol, score, isValid, label };
}

interface PasswordStrengthFieldProps {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoComplete?: string;
  showStrength?: boolean;
  required?: boolean;
  error?: string;
}

export const PasswordStrengthField: React.FC<PasswordStrengthFieldProps> = ({
  id,
  label,
  value,
  onChange,
  placeholder = '••••••••••••',
  autoComplete = 'current-password',
  showStrength = false,
  required = true,
  error
}) => {
  const [visible, setVisible] = useState(false);
  const strength = evaluatePasswordStrength(value);

  const barColor =
    strength.score <= 2 ? 'bg-rose-500' :
    strength.score === 3 ? 'bg-amber-500' :
    strength.score === 4 ? 'bg-indigo-500' : 'bg-emerald-500';

  const barWidthPct = value.length === 0 ? 0 : Math.max(20, Math.min(100, (strength.score / 5) * 100));

  return (
    <div>
      <label htmlFor={id} className="block text-xs font-semibold text-slate-700 mb-1.5">
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          type={visible ? 'text' : 'password'}
          required={required}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          autoComplete={autoComplete}
          className={`w-full rounded-xl border bg-white px-3.5 py-2.5 pr-10 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 transition ${
            error
              ? 'border-rose-300 focus:border-rose-500 focus:ring-rose-500/20'
              : 'border-slate-200 focus:border-indigo-500 focus:ring-indigo-500/20'
          }`}
        />
        <button
          type="button"
          onClick={() => setVisible((v) => !v)}
          aria-label={visible ? 'Hide password' : 'Show password'}
          className="absolute inset-y-0 right-0 flex items-center px-3 text-slate-400 hover:text-slate-600 transition"
        >
          {visible ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
        </button>
      </div>

      {error && (
        <p className="mt-1 text-xs text-rose-600 font-medium">{error}</p>
      )}

      {showStrength && value.length > 0 && (
        <div className="mt-2.5 space-y-2 rounded-xl bg-slate-50 border border-slate-200/80 p-3">
          <div className="flex items-center justify-between text-[11px]">
            <span className="font-medium text-slate-600">Password strength</span>
            <span className={`font-semibold ${
              strength.score <= 2 ? 'text-rose-600' :
              strength.score === 3 ? 'text-amber-600' :
              strength.score === 4 ? 'text-indigo-600' : 'text-emerald-600'
            }`}>
              {strength.label}
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-slate-200 overflow-hidden">
            <div
              className={`h-full rounded-full transition-all duration-300 ${barColor}`}
              style={{ width: `${barWidthPct}%` }}
            />
          </div>
          <div className="grid grid-cols-2 gap-1.5 pt-0.5 text-[11px]">
            {[
              { ok: strength.minLength, text: '10+ characters' },
              { ok: strength.hasUpper, text: 'Uppercase letter' },
              { ok: strength.hasLower, text: 'Lowercase letter' },
              { ok: strength.hasDigit, text: 'Number (0-9)' },
              { ok: strength.hasSymbol, text: 'Special character' }
            ].map((req) => (
              <div key={req.text} className={`flex items-center gap-1.5 ${req.ok ? 'text-emerald-700' : 'text-slate-500'}`}>
                {req.ok ? <Check className="w-3.5 h-3.5 text-emerald-600 shrink-0" /> : <X className="w-3.5 h-3.5 text-slate-400 shrink-0" />}
                <span>{req.text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
