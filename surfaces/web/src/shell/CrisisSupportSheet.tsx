import { Button, DialogHost } from '../ui';
import { useCareAction, useCheckCarePause } from './care-pause';

const LOCAL_CARD = {
  title: '需要帮助',
  safetyQuestion: '你现在眼前安全吗？如果有危险，请先离开危险的环境，联系当地紧急服务。',
  trustedContact: '可以联系一位你信任的人，请对方现在陪在你身边。',
  localEmergencyGuidance: '如果想找当地支持，可以请身边的人陪你一起查找当地医疗机构公布的求助方式。',
  assurance: '我们不作心理诊断，不建立永久高危档案，也绝不会未经你同意自动联系家长、老师或其他人。',
};

export function CrisisSupportSheet({ onClose }: { onClose: () => void }) {
  const { active, busy, message, toggle } = useCareAction();
  useCheckCarePause('support');
  return (
    <DialogHost open title={LOCAL_CARD.title} onClose={onClose} className="crisis-support"
      footer={<div className="crisis-action">
        {message && <span role="status">{message}</span>}
        <Button variant="tonal" disabled={busy} onClick={toggle}>
          {active ? '我现在好些了，恢复学习节奏' : '先暂停学习提醒 24 小时'}
        </Button>
      </div>}
    >
      <div className="crisis-guidance">
        <p>{LOCAL_CARD.safetyQuestion}</p>
        <p>{LOCAL_CARD.trustedContact}</p>
        <p>{LOCAL_CARD.localEmergencyGuidance}</p>
        <p>{LOCAL_CARD.assurance}</p>
      </div>
    </DialogHost>
  );
}
