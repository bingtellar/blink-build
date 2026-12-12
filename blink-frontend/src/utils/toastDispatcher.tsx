import { toast } from 'react-hot-toast';
import { NotificationToast } from '../components/NotificationToast';

const formatCurrencyPrefix = (currency?: string): string => {
  const code = currency?.trim().toUpperCase();
  if (!code || code === 'USD' || code === 'USDC') return '$';

  switch (code) {
    case 'NGN': return '₦';
    case 'GBP': return '£';
    case 'EUR': return '€';
    case 'GHS': return 'GH₵';
    case 'KES': return 'KSh ';
    case 'UGX': return 'USh ';
    case 'TZS': return 'TSh ';
    case 'RWF': return 'FRw ';
    case 'ZAR': return 'R';
    case 'XOF': return 'CFA ';
    case 'XAF': return 'FCFA ';
    default:
      return `${code} `;
  }
};

export const dispatchDepositToast = (
  amount: string,
  txId: string,
  isDeposit: boolean,
  currency: string = 'USD'
) => {
  const prefix = formatCurrencyPrefix(currency);
  toast.custom((t) => (
    <NotificationToast
      type="success"
      title={isDeposit ? "Incoming deposit" : "Payment Sent"}
      message={
        isDeposit
          ? `${prefix}${amount} successfully confirmed and received.`
          : `Your transfer of ${prefix}${amount} was successfully delivered.`
      }
      onClose={() => toast.dismiss(t.id)}
    />
  ), { id: `success_${txId}`, duration: 6000 });
};

export const dispatchErrorToast = (txId: string) => {
  toast.custom((t) => (
    <NotificationToast
      type="error"
      title="Transaction Failed"
      message="The transaction was cancelled and funds were refunded."
      onClose={() => toast.dismiss(t.id)}
    />
  ), { id: `error_${txId}`, duration: 6000 });
};