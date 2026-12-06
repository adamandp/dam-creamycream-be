import { BadRequestException } from '@nestjs/common';

export const validateUpdate = <T extends object>(
  newData: T,
  oldData: Partial<{ [K in keyof T]: T[K] | null }>,
) => {
  oldData = oldData ?? {};

  const updatedFields = Object.fromEntries(
    Object.entries(newData).filter(
      ([key, value]: [string, unknown]) => oldData[key as keyof T] !== value,
    ),
  );

  const sameFields = Object.fromEntries(
    Object.entries(newData).filter(
      ([key, value]: [string, unknown]) => oldData[key as keyof T] === value,
    ),
  );

  if (Object.keys(updatedFields).length === 0)
    throw new BadRequestException(
      `📭 No changes detected. Everything is already up to date! 👍`,
    );

  if (Object.keys(sameFields).length > 0)
    throw new BadRequestException(
      `📭 No changes detected in ${Object.keys(sameFields).join(', ')} fields. Everything’s already up to date!`,
    );

  // All requested fields are changed after the checks above.
  return { ...newData };
};
