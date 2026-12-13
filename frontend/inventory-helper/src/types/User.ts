export interface User {
  id: number;
  name?: string;
  username: string;
  email: string;
  role: 'admin' | 'listing' | 'packing' | 'warehouse_l1' | 'warehouse_l2' | 'accounts';
  isActive: boolean;
  /** Checkpoint 1: the one owner, whose account only the owner can change. */
  isOwner?: boolean;
  /** Two-step sign-in is on for this person. */
  mfaEnabled?: boolean;
  /** This person's access makes two-step sign-in required (admins, money, people, customer details). */
  mfaRequired?: boolean;
  createdAt?: string;
  updatedAt?: string;
} 