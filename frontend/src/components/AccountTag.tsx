import { tagColors } from '../utils/colors';

interface Props {
  tag: string;
}

export default function AccountTag({ tag }: Props) {
  const { bg, text } = tagColors(tag);
  return (
    <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium ${bg} ${text}`}>
      {tag}
    </span>
  );
}
