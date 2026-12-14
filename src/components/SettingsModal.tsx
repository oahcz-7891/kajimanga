import { XIcon } from '@primer/octicons-react'
import SettingsForm from './SettingsForm'
import type { AppSettings, ConfigMap, ProviderKey, ReaderAction } from '../lib/types'

interface Props {
  configs: ConfigMap
  provider: ProviderKey
  appSettings: AppSettings
  onSave: (c: ConfigMap, provider: ProviderKey) => void
  onAppSettingsSave: (s: AppSettings) => void
  /** 顶栏主按钮修改后立即生效（不等保存） */
  onReaderActionChange: (action: ReaderAction) => void
  onClose: () => void
}

export default function SettingsModal({
  configs,
  provider,
  appSettings,
  onSave,
  onAppSettingsSave,
  onReaderActionChange,
  onClose,
}: Props) {
  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-title">设置</span>
          <button className="icon-btn" onClick={onClose} title="关闭">
            <XIcon size={16} />
          </button>
        </div>
        <div className="modal-scroll">
          <SettingsForm
            configs={configs}
            provider={provider}
            appSettings={appSettings}
            onSave={onSave}
            onAppSettingsSave={onAppSettingsSave}
            onReaderActionChange={onReaderActionChange}
            onClose={onClose}
          />
        </div>
      </div>
    </div>
  )
}