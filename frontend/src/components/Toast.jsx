export default function Toast({ message }) {
  if (!message) return null;
  return (
    <div className="tst" role="status">
      <span>{message}</span>
    </div>
  );
}