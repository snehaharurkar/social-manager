import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  Clock,
  FileSpreadsheet,
  GitBranch,
  Layers,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Save,
  ShoppingBag,
  Sparkles,
  Trash2,
  Zap
} from 'lucide-react';
import { api } from '../../api';
import type { WhatsAppAccount } from '../../types';

interface WhatsAppVisualBuilderTabProps {
  accounts: WhatsAppAccount[];
  selectedAccountId: string;
  onNotify: (type: 'ok' | 'err', text: string) => void;
}

const TRIGGER_TYPES = [
  { id: 'incoming_message', label: 'Incoming WhatsApp Message' },
  { id: 'new_contact', label: 'New Contact Added' },
  { id: 'new_lead', label: 'New Lead Captured' },
  { id: 'keyword_match', label: 'Specific Keyword Match' },
  { id: 'user_registration', label: 'New User Registration' },
  { id: 'form_submission', label: 'Form / Flow Submission' },
  { id: 'appointment_booked', label: 'Appointment Booked' },
  { id: 'appointment_reminder', label: 'Appointment Reminder' },
  { id: 'order_placed', label: 'Order Placed (E-Commerce)' },
  { id: 'payment_completed', label: 'Payment Completed' },
  { id: 'payment_pending', label: 'Payment Pending' },
  { id: 'order_status_changed', label: 'Order Status Changed' },
  { id: 'scheduled_time', label: 'Scheduled Trigger' },
  { id: 'webhook_event', label: 'Webhook / API Event' },
  { id: 'custom_event', label: 'Custom Application Event' }
];

const NODE_PALETTE = [
  { type: 'condition', label: 'YES / NO Condition', color: 'border-amber-300 bg-amber-50' },
  { type: 'wait', label: 'Wait / Delay', color: 'border-sky-300 bg-sky-50' },
  { type: 'send_whatsapp', label: 'Send WhatsApp Message', color: 'border-emerald-300 bg-emerald-50' },
  { type: 'send_template', label: 'Send Approved Template', color: 'border-teal-300 bg-teal-50' },
  { type: 'ai_reply', label: 'AI Generate Response', color: 'border-violet-300 bg-violet-50' },
  { type: 'create_crm_lead', label: 'Create / Update CRM Lead', color: 'border-indigo-300 bg-indigo-50' },
  { type: 'add_tag', label: 'Add Contact Tag', color: 'border-slate-300 bg-slate-50' },
  { type: 'assign_member', label: 'Assign Team Member', color: 'border-blue-300 bg-blue-50' },
  { type: 'notify_admin', label: 'Notify Administrator', color: 'border-orange-300 bg-orange-50' },
  { type: 'transfer_human', label: 'Transfer to Human', color: 'border-rose-300 bg-rose-50' },
  { type: 'resolve_conversation', label: 'Mark Resolved', color: 'border-emerald-300 bg-emerald-50' }
];

export const WhatsAppVisualBuilderTab: React.FC<WhatsAppVisualBuilderTabProps> = ({
  accounts,
  selectedAccountId,
  onNotify
}) => {
  const [subTab, setSubTab] = useState<'workflows' | 'followups' | 'events' | 'flows'>('workflows');

  const [workflows, setWorkflows] = useState<any[]>([]);
  const [runs, setRuns] = useState<any[]>([]);
  const [logs, setLogs] = useState<any[]>([]);
  const [followups, setFollowups] = useState<any[]>([]);
  const [enrollments, setEnrollments] = useState<any[]>([]);
  const [flows, setFlows] = useState<any[]>([]);
  const [flowSubmissions, setFlowSubmissions] = useState<any[]>([]);
  const [ecomEvents, setEcomEvents] = useState<any[]>([]);

  // Visual Drag-and-Drop Builder State
  const [editingWfId, setEditingWfId] = useState<number | null>(null);
  const [wfName, setWfName] = useState('New Lead Welcome & 1-Day Follow-Up');
  const [wfAccountId, setWfAccountId] = useState(selectedAccountId !== 'all' ? selectedAccountId : (accounts[0]?.id || ''));
  const [wfTrigger, setWfTrigger] = useState('user_registration');
  const [wfTriggerKeyword, setWfTriggerKeyword] = useState('');
  const [wfNodes, setWfNodes] = useState<any[]>([
    { id: 'node_1', type: 'send_whatsapp', label: 'Send Welcome WhatsApp', config: { message: 'Hi {{name}}! Welcome aboard. Reply anytime if you have questions!' } },
    { id: 'node_2', type: 'wait', label: 'Wait 1 Day', config: { delayValue: 24, delayUnit: 'hours' } },
    { id: 'node_3', type: 'condition', label: 'Did Customer Reply?', config: { conditionType: 'customer_replied', value: 'false' } },
    { id: 'node_4', type: 'send_whatsapp', label: 'Send Follow-Up', config: { message: 'Hi {{name}}, just checking in to see if you need help getting started!' } },
    { id: 'node_5', type: 'add_tag', label: 'Tag Engaged', config: { tag: 'replied' } }
  ]);
  const [wfEdges, setWfEdges] = useState<any[]>([
    { from: 'node_1', to: 'node_2' },
    { from: 'node_2', to: 'node_3' },
    { from: 'node_3', to: 'node_4', branch: 'true' },
    { from: 'node_3', to: 'node_5', branch: 'false' }
  ]);
  const [selectedNodeId, setSelectedNodeId] = useState<string>('node_1');
  const [draggedNodeIdx, setDraggedNodeIdx] = useState<number | null>(null);
  const [testPhone, setTestPhone] = useState('919876543210');

  // Follow-up Sequence Form
  const [fupForm, setFupForm] = useState({
    account_id: selectedAccountId !== 'all' ? selectedAccountId : (accounts[0]?.id || ''),
    name: '',
    trigger_event: 'inquiry_no_reply',
    delayValue: 24,
    delayUnit: 'hours',
    step1Message: 'Hi {{name}}, following up on your inquiry — happy to answer any questions!',
    stop_on_reply: true,
    stop_on_converted: true,
    stop_on_opt_out: true,
    respect_business_hours: true,
    max_followups: 3
  });

  // Event & E-Commerce Test Form
  const [eventForm, setEventForm] = useState({
    accountId: selectedAccountId !== 'all' ? selectedAccountId : (accounts[0]?.id || ''),
    eventType: 'user_registration',
    phone_number: '919876543210',
    name: 'Test Customer',
    order_id: 'ORD-1001',
    amount: '₹2,499'
  });

  // WhatsApp Flow Form
  const [flowForm, setFlowForm] = useState({
    account_id: selectedAccountId !== 'all' ? selectedAccountId : (accounts[0]?.id || ''),
    name: 'Customer Appointment Booking Flow',
    category: 'APPOINTMENT_BOOKING',
    endpoint_uri: '',
    flow_json: JSON.stringify({
      version: '5.0',
      screens: [{ id: 'WELCOME', title: 'Book Appointment', data: {}, layout: { type: 'SingleColumnLayout', children: [] } }]
    }, null, 2)
  });

  const loadAll = async () => {
    try {
      const [wfRes, fupRes, flRes, ecRes] = await Promise.all([
        api.getWhatsAppWorkflows(selectedAccountId),
        api.getWhatsAppFollowups(selectedAccountId),
        api.getWhatsAppFlows(selectedAccountId),
        api.getWhatsAppEcommerceEvents(selectedAccountId)
      ]);
      setWorkflows(wfRes.workflows);
      setRuns(wfRes.runs);
      setLogs(wfRes.logs);
      setFollowups(fupRes.sequences);
      setEnrollments(fupRes.enrollments);
      setFlows(flRes.flows);
      setFlowSubmissions(flRes.submissions);
      setEcomEvents(ecRes);
    } catch {}
  };

  useEffect(() => {
    loadAll();
  }, [selectedAccountId]);

  const addNodeFromPalette = (item: typeof NODE_PALETTE[number], insertAtIdx?: number) => {
    const newId = `node_${Date.now().toString(36)}`;
    const newNode = {
      id: newId,
      type: item.type,
      label: item.label,
      config: item.type === 'wait'
        ? { delayValue: 1, delayUnit: 'hours' }
        : item.type === 'condition'
          ? { conditionType: 'message_contains', operator: 'contains', value: '' }
          : { message: '' }
    };
    const nextNodes = [...wfNodes];
    if (insertAtIdx !== undefined) nextNodes.splice(insertAtIdx, 0, newNode);
    else nextNodes.push(newNode);

    // Automatically chain sequential edges cleanly while preserving condition branches
    const nextEdges = [...wfEdges];
    if (nextNodes.length >= 2) {
      const prev = nextNodes[nextNodes.length - 2];
      if (prev.type !== 'condition' && !nextEdges.some((e) => e.from === prev.id)) {
        nextEdges.push({ from: prev.id, to: newId });
      }
    }
    setWfNodes(nextNodes);
    setWfEdges(nextEdges);
    setSelectedNodeId(newId);
  };

  const handleReorderDrop = (targetIdx: number) => {
    if (draggedNodeIdx === null || draggedNodeIdx === targetIdx) return;
    const copy = [...wfNodes];
    const [moved] = copy.splice(draggedNodeIdx, 1);
    copy.splice(targetIdx, 0, moved);
    setWfNodes(copy);
    setDraggedNodeIdx(null);
  };

  const handleSaveWorkflow = async (asDraft = false) => {
    try {
      const saved = await api.saveWhatsAppWorkflow({
        id: editingWfId || undefined,
        account_id: wfAccountId || '',
        name: wfName,
        trigger_type: wfTrigger,
        trigger_config: wfTriggerKeyword ? { keyword: wfTriggerKeyword } : {},
        nodes: wfNodes,
        edges: wfEdges,
        is_enabled: !asDraft,
        is_draft: asDraft
      });
      setEditingWfId(saved.id);
      onNotify('ok', asDraft ? 'Workflow draft saved.' : 'Visual workflow saved & activated!');
      await loadAll();
    } catch (err: any) {
      onNotify('err', err.message);
    }
  };

  const selectedNode = wfNodes.find((n) => n.id === selectedNodeId) || wfNodes[0];

  const updateSelectedNode = (patch: Record<string, any>) => {
    if (!selectedNode) return;
    setWfNodes((prev) =>
      prev.map((n) =>
        n.id === selectedNode.id
          ? { ...n, ...patch, config: patch.config ? { ...(n.config || {}), ...patch.config } : n.config }
          : n
      )
    );
  };

  return (
    <div className="space-y-5">
      {/* Sub-navigation */}
      <div className="flex flex-wrap gap-2 bg-white border border-slate-200 rounded-2xl p-3">
        {[
          { id: 'workflows', label: `Visual Workflow Builder (${workflows.length})`, icon: GitBranch },
          { id: 'followups', label: `Follow-Up Sequences (${followups.length})`, icon: Clock },
          { id: 'events', label: 'App & E-Commerce Triggers', icon: ShoppingBag },
          { id: 'flows', label: `WhatsApp Flows & Forms (${flows.length})`, icon: FileSpreadsheet }
        ].map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id as any)}
              className={`px-3.5 py-2 rounded-xl text-xs font-semibold flex items-center gap-1.5 ${
                subTab === t.id ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              <Icon className="w-3.5 h-3.5" /> {t.label}
            </button>
          );
        })}
      </div>

      {/* =================================================================== */}
      {/* 1. NATIVE DRAG-AND-DROP VISUAL WORKFLOW BUILDER */}
      {/* =================================================================== */}
      {subTab === 'workflows' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Left Palette: Drag-and-Drop Components */}
            <div className="lg:col-span-3 bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500 flex items-center gap-1.5">
                <Layers className="w-3.5 h-3.5 text-emerald-600" /> Native Workflow Nodes
              </h3>
              <p className="text-[11px] text-slate-500">Click or drag nodes onto the canvas. Drag cards on the canvas to reorder.</p>
              <div className="space-y-1.5">
                {NODE_PALETTE.map((item) => (
                  <div
                    key={item.type}
                    draggable
                    onDragStart={(e) => e.dataTransfer.setData('paletteType', item.type)}
                    onClick={() => addNodeFromPalette(item)}
                    className={`p-2.5 rounded-xl border text-xs font-semibold cursor-pointer hover:shadow-xs flex items-center justify-between ${item.color}`}
                  >
                    <span>{item.label}</span>
                    <Plus className="w-3.5 h-3.5 opacity-60" />
                  </div>
                ))}
              </div>
            </div>

            {/* Center Canvas */}
            <div
              className="lg:col-span-5 bg-slate-50 border-2 border-dashed border-slate-300 rounded-2xl p-4 space-y-3"
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                const pType = e.dataTransfer.getData('paletteType');
                const found = NODE_PALETTE.find((x) => x.type === pType);
                if (found) addNodeFromPalette(found);
              }}
            >
              {/* Trigger Header Card */}
              <div className="bg-white border-2 border-emerald-500 rounded-2xl p-3.5 space-y-2 shadow-xs">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 flex items-center gap-1">
                    <Zap className="w-3 h-3" /> Workflow Trigger
                  </span>
                  <select value={wfAccountId} onChange={(e) => setWfAccountId(e.target.value)} className="text-[11px] border border-slate-200 rounded-lg px-2 py-1">
                    <option value="">All WhatsApp Accounts</option>
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.account_name}</option>)}
                  </select>
                </div>
                <input value={wfName} onChange={(e) => setWfName(e.target.value)} placeholder="Workflow Name" className="w-full px-2.5 py-1.5 text-xs font-bold border border-slate-200 rounded-lg" />
                <select value={wfTrigger} onChange={(e) => setWfTrigger(e.target.value)} className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg">
                  {TRIGGER_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                </select>
                {wfTrigger === 'keyword_match' && (
                  <input value={wfTriggerKeyword} onChange={(e) => setWfTriggerKeyword(e.target.value)} placeholder="Keyword to match (e.g. pricing)" className="w-full px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg" />
                )}
              </div>

              {/* Draggable Nodes Sequence + Connections */}
              <div className="space-y-2">
                {wfNodes.map((node, idx) => {
                  const isSelected = selectedNode?.id === node.id;
                  const outEdges = wfEdges.filter((e) => e.from === node.id);
                  return (
                    <div
                      key={node.id}
                      draggable
                      onDragStart={() => setDraggedNodeIdx(idx)}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => handleReorderDrop(idx)}
                      onClick={() => setSelectedNodeId(node.id)}
                      className={`bg-white rounded-2xl p-3 border-2 cursor-pointer transition-all ${
                        isSelected ? 'border-indigo-500 shadow-sm' : 'border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="w-5 h-5 rounded-full bg-slate-900 text-white text-[10px] font-bold flex items-center justify-center">{idx + 1}</span>
                          <span className="text-xs font-bold text-slate-800">{node.label || node.type}</span>
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">{node.type}</span>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setWfNodes((p) => p.filter((x) => x.id !== node.id));
                            setWfEdges((p) => p.filter((ed) => ed.from !== node.id && ed.to !== node.id));
                          }}
                          className="text-rose-500 hover:bg-rose-50 p-1 rounded"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="mt-1.5 text-[10px] text-slate-500 flex flex-wrap items-center gap-2">
                        {outEdges.length > 0 ? outEdges.map((ed, i) => (
                          <span key={i} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-700 font-semibold">
                            {ed.branch ? `${ed.branch.toUpperCase()} ` : ''}<ArrowRight className="w-2.5 h-2.5" /> {wfNodes.find((n) => n.id === ed.to)?.label || ed.to}
                          </span>
                        )) : <span className="italic text-slate-400">End of branch (connect in Inspector)</span>}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap gap-2 pt-2">
                <button type="button" onClick={() => handleSaveWorkflow(false)} className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5">
                  <Save className="w-3.5 h-3.5" /> Save &amp; Activate
                </button>
                <button type="button" onClick={() => handleSaveWorkflow(true)} className="px-3 py-2 border border-slate-200 bg-white rounded-xl text-xs font-semibold">
                  Save Draft
                </button>
                <button
                  type="button"
                  onClick={() => { setEditingWfId(null); setWfNodes([]); setWfEdges([]); }}
                  className="px-3 py-2 border border-slate-200 bg-white rounded-xl text-xs"
                >
                  Clear Canvas
                </button>
              </div>
            </div>

            {/* Right Inspector: Node Config & Edge Branching */}
            <div className="lg:col-span-4 bg-white border border-slate-200 rounded-2xl p-4 space-y-4">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-500">Node &amp; Branch Inspector</h3>
              {selectedNode ? (
                <div className="space-y-3 text-xs">
                  <div>
                    <label className="text-[11px] font-semibold text-slate-600">Step Label</label>
                    <input value={selectedNode.label || ''} onChange={(e) => updateSelectedNode({ label: e.target.value })} className="w-full mt-1 px-3 py-1.5 border border-slate-200 rounded-lg" />
                  </div>

                  {selectedNode.type === 'condition' && (
                    <div className="space-y-2 p-3 bg-amber-50/70 border border-amber-200 rounded-xl">
                      <label className="text-[11px] font-bold text-amber-900">Condition Rule</label>
                      <select
                        value={selectedNode.config?.conditionType || 'message_contains'}
                        onChange={(e) => updateSelectedNode({ config: { conditionType: e.target.value } })}
                        className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg bg-white"
                      >
                        <option value="message_contains">Message Contains</option>
                        <option value="ai_intent">AI Detected Intent</option>
                        <option value="contact_tag">Contact Has Tag</option>
                        <option value="lead_status">Lead Status</option>
                        <option value="lead_quality">Lead Quality (hot/warm/cold)</option>
                        <option value="customer_replied">Customer Did Not Reply / Replied</option>
                        <option value="business_hours">Within Business Hours</option>
                        <option value="window_24h">Within 24h Window</option>
                      </select>
                      <input
                        value={selectedNode.config?.value || ''}
                        onChange={(e) => updateSelectedNode({ config: { value: e.target.value } })}
                        placeholder="Comparison value (e.g. pricing or false)"
                        className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg bg-white"
                      />
                      <div className="grid grid-cols-2 gap-2 pt-1">
                        <div>
                          <span className="text-[10px] font-bold text-emerald-700">YES (TRUE) Target</span>
                          <select
                            value={wfEdges.find((e) => e.from === selectedNode.id && e.branch === 'true')?.to || ''}
                            onChange={(e) => {
                              const target = e.target.value;
                              setWfEdges((prev) => [
                                ...prev.filter((x) => !(x.from === selectedNode.id && x.branch === 'true')),
                                ...(target ? [{ from: selectedNode.id, to: target, branch: 'true' }] : [])
                              ]);
                            }}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-200 rounded-lg bg-white text-[11px]"
                          >
                            <option value="">End</option>
                            {wfNodes.filter((n) => n.id !== selectedNode.id).map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}
                          </select>
                        </div>
                        <div>
                          <span className="text-[10px] font-bold text-rose-700">NO (FALSE) Target</span>
                          <select
                            value={wfEdges.find((e) => e.from === selectedNode.id && e.branch === 'false')?.to || ''}
                            onChange={(e) => {
                              const target = e.target.value;
                              setWfEdges((prev) => [
                                ...prev.filter((x) => !(x.from === selectedNode.id && x.branch === 'false')),
                                ...(target ? [{ from: selectedNode.id, to: target, branch: 'false' }] : [])
                              ]);
                            }}
                            className="w-full mt-0.5 px-2 py-1 border border-slate-200 rounded-lg bg-white text-[11px]"
                          >
                            <option value="">End</option>
                            {wfNodes.filter((n) => n.id !== selectedNode.id).map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}
                          </select>
                        </div>
                      </div>
                    </div>
                  )}

                  {selectedNode.type !== 'condition' && (
                    <div>
                      <label className="text-[11px] font-semibold text-slate-600">Next Step Connection</label>
                      <select
                        value={wfEdges.find((e) => e.from === selectedNode.id)?.to || ''}
                        onChange={(e) => {
                          const target = e.target.value;
                          setWfEdges((prev) => [
                            ...prev.filter((x) => x.from !== selectedNode.id),
                            ...(target ? [{ from: selectedNode.id, to: target }] : [])
                          ]);
                        }}
                        className="w-full mt-1 px-2.5 py-1.5 border border-slate-200 rounded-lg"
                      >
                        <option value="">-- End Workflow --</option>
                        {wfNodes.filter((n) => n.id !== selectedNode.id).map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}
                      </select>
                    </div>
                  )}

                  {selectedNode.type === 'wait' && (
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="text-[11px] font-semibold text-slate-600">Delay Value</label>
                        <input type="number" min={1} value={selectedNode.config?.delayValue || 1} onChange={(e) => updateSelectedNode({ config: { delayValue: Number(e.target.value) } })} className="w-full mt-1 px-2.5 py-1.5 border border-slate-200 rounded-lg" />
                      </div>
                      <div>
                        <label className="text-[11px] font-semibold text-slate-600">Unit</label>
                        <select value={selectedNode.config?.delayUnit || 'hours'} onChange={(e) => updateSelectedNode({ config: { delayUnit: e.target.value } })} className="w-full mt-1 px-2.5 py-1.5 border border-slate-200 rounded-lg">
                          <option value="minutes">Minutes</option>
                          <option value="hours">Hours</option>
                          <option value="days">Days</option>
                        </select>
                      </div>
                    </div>
                  )}

                  {(selectedNode.type === 'send_whatsapp' || selectedNode.type === 'notify_admin') && (
                    <div>
                      <label className="text-[11px] font-semibold text-slate-600">Message Text (supports {'{{name}}'})</label>
                      <textarea rows={3} value={selectedNode.config?.message || ''} onChange={(e) => updateSelectedNode({ config: { message: e.target.value } })} className="w-full mt-1 px-2.5 py-1.5 border border-slate-200 rounded-lg" />
                    </div>
                  )}

                  {selectedNode.type === 'send_template' && (
                    <div className="space-y-2">
                      <input value={selectedNode.config?.templateName || ''} onChange={(e) => updateSelectedNode({ config: { templateName: e.target.value } })} placeholder="Approved Meta Template Name" className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg" />
                      <input value={selectedNode.config?.language || 'en_US'} onChange={(e) => updateSelectedNode({ config: { language: e.target.value } })} placeholder="Language (en_US)" className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg" />
                    </div>
                  )}

                  {selectedNode.type === 'add_tag' && (
                    <input value={selectedNode.config?.tag || ''} onChange={(e) => updateSelectedNode({ config: { tag: e.target.value } })} placeholder="Tag name (e.g. vip)" className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg" />
                  )}

                  {selectedNode.type === 'assign_member' && (
                    <input value={selectedNode.config?.member || ''} onChange={(e) => updateSelectedNode({ config: { member: e.target.value } })} placeholder="Team member name" className="w-full px-2.5 py-1.5 border border-slate-200 rounded-lg" />
                  )}
                </div>
              ) : (
                <p className="text-xs text-slate-400">Select or add a node on the canvas to configure its settings.</p>
              )}
            </div>
          </div>

          {/* Saved Workflows & Execution Runs */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-slate-900">Saved Native Workflows</h4>
                <input value={testPhone} onChange={(e) => setTestPhone(e.target.value)} placeholder="Test phone..." className="px-2.5 py-1 text-[11px] border border-slate-200 rounded-lg font-mono w-32" />
              </div>
              {workflows.map((wf) => (
                <div key={wf.id} className="p-3 bg-slate-50 border border-slate-200 rounded-xl flex items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-bold text-slate-900">{wf.name}</p>
                    <p className="text-[10px] text-slate-500">Trigger: {wf.trigger_type} · Runs: {wf.run_count || 0} · Status: {wf.last_status || (wf.is_enabled ? 'active' : 'paused')}</p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingWfId(wf.id);
                        setWfName(wf.name);
                        setWfTrigger(wf.trigger_type);
                        setWfAccountId(wf.account_id || '');
                        try { setWfNodes(JSON.parse(wf.nodes_json || '[]')); } catch {}
                        try { setWfEdges(JSON.parse(wf.edges_json || '[]')); } catch {}
                      }}
                      className="px-2 py-1 text-[10px] border border-slate-200 bg-white rounded-lg font-semibold"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => api.runWhatsAppWorkflow(wf.id, { phone_number: testPhone, name: 'Test User' }).then(loadAll).catch((e) => onNotify('err', e.message))}
                      className="px-2 py-1 text-[10px] bg-emerald-600 text-white rounded-lg font-semibold flex items-center gap-1"
                    >
                      <Play className="w-2.5 h-2.5" /> Run
                    </button>
                    <button
                      type="button"
                      onClick={() => api.toggleWhatsAppWorkflow(wf.id).then(loadAll)}
                      className={`px-2 py-1 text-[10px] rounded-lg font-semibold ${wf.is_enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}`}
                    >
                      {wf.is_enabled ? 'ON' : 'OFF'}
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3">
              <h4 className="text-xs font-bold text-slate-900">Execution Logs &amp; Error Retries</h4>
              <div className="space-y-2 max-h-64 overflow-y-auto">
                {runs.map((r) => (
                  <div key={r.id} className="p-2.5 bg-slate-50 border border-slate-200 rounded-xl text-[11px] flex items-center justify-between gap-2">
                    <div>
                      <p className="font-semibold text-slate-800">Run #{r.id} · +{r.phone_number || 'n/a'} ({r.trigger_event})</p>
                      {r.error_message && <p className="text-rose-600 text-[10px]">{r.error_message}</p>}
                    </div>
                    <div className="flex items-center gap-2">
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                        r.status === 'completed' ? 'bg-emerald-100 text-emerald-700' : r.status === 'failed' ? 'bg-rose-100 text-rose-700' : 'bg-amber-100 text-amber-800'
                      }`}>{r.status}</span>
                      {r.status === 'failed' && (
                        <button type="button" onClick={() => api.retryWhatsAppWorkflowRun(r.id).then(loadAll)} className="px-2 py-0.5 bg-amber-50 border border-amber-200 rounded text-[10px] font-semibold flex items-center gap-1">
                          <RotateCcw className="w-2.5 h-2.5" /> Retry
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* 2. FOLLOW-UP SEQUENCES */}
      {/* =================================================================== */}
      {subTab === 'followups' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api.saveWhatsAppFollowup({
                  account_id: fupForm.account_id || accounts[0]?.id,
                  name: fupForm.name,
                  trigger_event: fupForm.trigger_event,
                  steps: [{ delayValue: fupForm.delayValue, delayUnit: fupForm.delayUnit, message: fupForm.step1Message }],
                  stop_on_reply: fupForm.stop_on_reply,
                  stop_on_converted: fupForm.stop_on_converted,
                  stop_on_opt_out: fupForm.stop_on_opt_out,
                  respect_business_hours: fupForm.respect_business_hours,
                  max_followups: fupForm.max_followups
                });
                setFupForm((p) => ({ ...p, name: '' }));
                onNotify('ok', 'Follow-up sequence created.');
                await loadAll();
              } catch (err: any) {
                onNotify('err', err.message);
              }
            }}
            className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3 text-xs"
          >
            <h3 className="text-sm font-bold text-slate-900">Create Follow-Up Automation</h3>
            <input required value={fupForm.name} onChange={(e) => setFupForm({ ...fupForm, name: e.target.value })} placeholder="Sequence Name (e.g. Pricing No-Reply)" className="w-full px-3 py-2 border border-slate-200 rounded-xl" />
            <div className="grid grid-cols-2 gap-2">
              <input type="number" min={1} value={fupForm.delayValue} onChange={(e) => setFupForm({ ...fupForm, delayValue: Number(e.target.value) })} className="px-3 py-2 border border-slate-200 rounded-xl" />
              <select value={fupForm.delayUnit} onChange={(e) => setFupForm({ ...fupForm, delayUnit: e.target.value })} className="px-3 py-2 border border-slate-200 rounded-xl">
                <option value="minutes">Minutes Delay</option>
                <option value="hours">Hours Delay</option>
                <option value="days">Days Delay</option>
              </select>
            </div>
            <textarea rows={3} value={fupForm.step1Message} onChange={(e) => setFupForm({ ...fupForm, step1Message: e.target.value })} className="w-full px-3 py-2 border border-slate-200 rounded-xl" />
            <div className="space-y-1.5 text-[11px] text-slate-600">
              <label className="flex items-center gap-2"><input type="checkbox" checked={fupForm.stop_on_reply} onChange={(e) => setFupForm({ ...fupForm, stop_on_reply: e.target.checked })} /> Stop automatically when customer responds</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={fupForm.stop_on_converted} onChange={(e) => setFupForm({ ...fupForm, stop_on_converted: e.target.checked })} /> Stop when lead converts / closes</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={fupForm.stop_on_opt_out} onChange={(e) => setFupForm({ ...fupForm, stop_on_opt_out: e.target.checked })} /> Stop immediately if customer opts out</label>
              <label className="flex items-center gap-2"><input type="checkbox" checked={fupForm.respect_business_hours} onChange={(e) => setFupForm({ ...fupForm, respect_business_hours: e.target.checked })} /> Respect configured Business Hours</label>
            </div>
            <button type="submit" className="w-full py-2.5 bg-emerald-600 text-white rounded-xl font-bold">Save Follow-Up Sequence</button>
          </form>

          <div className="lg:col-span-7 space-y-3">
            {followups.map((s) => (
              <div key={s.id} className="bg-white border border-slate-200 rounded-2xl p-4 flex items-center justify-between">
                <div>
                  <h4 className="text-xs font-bold text-slate-900">{s.name}</h4>
                  <p className="text-[11px] text-slate-500">Enrolled: {s.enrolled_count} · Completed: {s.completed_count}</p>
                </div>
                <button type="button" onClick={() => api.deleteWhatsAppFollowup(s.id).then(loadAll)} className="text-rose-600 p-1.5 rounded-lg hover:bg-rose-50"><Trash2 className="w-4 h-4" /></button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* 3. APPLICATION & E-COMMERCE EVENT TRIGGERS */}
      {/* =================================================================== */}
      {subTab === 'events' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                const res = await api.triggerWhatsAppEvent({
                  accountId: eventForm.accountId,
                  eventType: eventForm.eventType,
                  payload: {
                    phone_number: eventForm.phone_number,
                    name: eventForm.name,
                    order_id: eventForm.order_id,
                    amount: eventForm.amount
                  }
                });
                onNotify('ok', `Dispatched "${eventForm.eventType}" (${res.triggeredWorkflowRuns} workflows triggered).`);
                await loadAll();
              } catch (err: any) {
                onNotify('err', err.message);
              }
            }}
            className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3 text-xs"
          >
            <h3 className="text-sm font-bold text-slate-900">Trigger App / E-Commerce Event</h3>
            <p className="text-[11px] text-slate-500">Native API endpoint: <code className="bg-slate-100 px-1.5 py-0.5 rounded">POST /api/whatsapp/events/trigger</code></p>
            <select value={eventForm.eventType} onChange={(e) => setEventForm({ ...eventForm, eventType: e.target.value })} className="w-full px-3 py-2 border border-slate-200 rounded-xl">
              {TRIGGER_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
            </select>
            <input value={eventForm.phone_number} onChange={(e) => setEventForm({ ...eventForm, phone_number: e.target.value })} placeholder="Customer Phone" className="w-full px-3 py-2 border border-slate-200 rounded-xl font-mono" />
            <input value={eventForm.name} onChange={(e) => setEventForm({ ...eventForm, name: e.target.value })} placeholder="Customer Name" className="w-full px-3 py-2 border border-slate-200 rounded-xl" />
            <div className="grid grid-cols-2 gap-2">
              <input value={eventForm.order_id} onChange={(e) => setEventForm({ ...eventForm, order_id: e.target.value })} placeholder="Order ID" className="px-3 py-2 border border-slate-200 rounded-xl" />
              <input value={eventForm.amount} onChange={(e) => setEventForm({ ...eventForm, amount: e.target.value })} placeholder="Amount" className="px-3 py-2 border border-slate-200 rounded-xl" />
            </div>
            <button type="submit" className="w-full py-2.5 bg-slate-900 text-white rounded-xl font-bold">Dispatch Application Event</button>
          </form>

          <div className="lg:col-span-7 bg-white border border-slate-200 rounded-2xl p-4 space-y-2.5">
            <h4 className="text-xs font-bold text-slate-900">Recent E-Commerce &amp; Event Log</h4>
            {ecomEvents.length === 0 && logs.length === 0 ? (
              <p className="text-xs text-slate-400 py-8 text-center">No events processed yet.</p>
            ) : (
              ecomEvents.map((ev) => (
                <div key={ev.id} className="p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs flex justify-between">
                  <div>
                    <p className="font-bold">{ev.event_type} · {ev.order_id}</p>
                    <p className="text-[11px] text-slate-500">+{ev.phone_number} ({ev.customer_name})</p>
                    {ev.error_message && <p className="text-[11px] text-amber-700">{ev.error_message}</p>}
                  </div>
                  <span className="text-[10px] font-bold uppercase">{ev.status}</span>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* =================================================================== */}
      {/* 4. WHATSAPP FLOWS & FORMS */}
      {/* =================================================================== */}
      {subTab === 'flows' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await api.saveWhatsAppFlow(flowForm);
                onNotify('ok', 'WhatsApp Flow definition saved locally.');
                await loadAll();
              } catch (err: any) {
                onNotify('err', err.message);
              }
            }}
            className="lg:col-span-5 bg-white border border-slate-200 rounded-2xl p-5 space-y-3 text-xs"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-900">WhatsApp Flows &amp; Forms</h3>
              <button
                type="button"
                onClick={() => api.syncWhatsAppFlows(flowForm.account_id).then(loadAll).catch((e) => onNotify('err', e.message))}
                className="px-2.5 py-1 border border-slate-200 rounded-lg text-[11px] font-semibold"
              >
                Sync from Meta
              </button>
            </div>
            <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-xl p-2.5">
              Official interactive WhatsApp Flows require a Meta Cloud API WABA ID and approved Flows permissions. Incoming Flow submissions (<code className="font-mono">nfm_reply</code>) automatically sync to Contacts CRM.
            </p>
            <input required value={flowForm.name} onChange={(e) => setFlowForm({ ...flowForm, name: e.target.value })} placeholder="Flow Name" className="w-full px-3 py-2 border border-slate-200 rounded-xl" />
            <select value={flowForm.category} onChange={(e) => setFlowForm({ ...flowForm, category: e.target.value })} className="w-full px-3 py-2 border border-slate-200 rounded-xl">
              <option value="APPOINTMENT_BOOKING">Appointment Booking</option>
              <option value="LEAD_GENERATION">Registration / Lead Capture</option>
              <option value="CUSTOMER_SUPPORT">Support Request</option>
              <option value="SURVEY">Customer Feedback / Survey</option>
              <option value="SIGN_UP">Sign Up</option>
            </select>
            <textarea rows={6} value={flowForm.flow_json} onChange={(e) => setFlowForm({ ...flowForm, flow_json: e.target.value })} className="w-full px-3 py-2 border border-slate-200 rounded-xl font-mono text-[11px]" />
            <button type="submit" className="w-full py-2.5 bg-emerald-600 text-white rounded-xl font-bold">Save Flow Definition</button>
          </form>

          <div className="lg:col-span-7 space-y-3">
            {flows.map((fl) => (
              <div key={fl.id} className="bg-white border border-slate-200 rounded-2xl p-4 flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-bold text-slate-900">{fl.name}</h4>
                  <p className="text-[11px] text-slate-500">Category: {fl.category} · Status: {fl.status} {fl.meta_flow_id ? `· Meta ID: ${fl.meta_flow_id}` : ''}</p>
                  {fl.sync_error && <p className="text-[11px] text-rose-600">{fl.sync_error}</p>}
                </div>
                <button
                  type="button"
                  onClick={() => api.publishWhatsAppFlow(fl.id).then(loadAll).catch((e) => onNotify('err', e.message))}
                  className="px-3 py-1.5 bg-indigo-600 text-white rounded-xl text-[11px] font-semibold"
                >
                  Upload to Meta
                </button>
              </div>
            ))}
            <div className="bg-white border border-slate-200 rounded-2xl p-4 space-y-2">
              <h4 className="text-xs font-bold text-slate-900">Captured Form / Flow Submissions ({flowSubmissions.length})</h4>
              {flowSubmissions.map((sub) => (
                <div key={sub.id} className="p-2.5 bg-slate-50 rounded-xl text-[11px] font-mono">
                  +{sub.phone_number}: {sub.response_json}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
