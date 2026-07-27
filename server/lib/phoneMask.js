// Shared phone-number masking for API responses. Used across the mobile
// families (mobileAuth's buildPhoneStatus, mobileIdentity's re-enrollment
// flow). Moved verbatim from index.js (routes phase) so a router can import
// it without cycling through index.js.
export const maskPhone = (phone) => (typeof phone === 'string' && phone.length >= 4
    ? `${phone.slice(0, 3)}••••${phone.slice(-2)}` : '••••');
