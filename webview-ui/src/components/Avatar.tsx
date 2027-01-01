import React from "react";
import { safeAvatarSource } from "../lobby";

interface AvatarProps {
  url: string;
  username: string;
  className?: string;
}

export default function Avatar({
  url,
  username,
  className,
}: AvatarProps) {
  return (
    <img
      src={safeAvatarSource(url, username)}
      alt={username}
      className={className}
    />
  );
}
