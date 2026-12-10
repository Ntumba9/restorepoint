import { IsInt, IsOptional, IsString, IsUUID, Max, Min, MinLength } from 'class-validator';

export class CreateRestoreDto {
  @IsUUID()
  backupArtifactId!: string;

  /** What this restore is for, in the operator's words. Never the source. */
  @IsString()
  @MinLength(3)
  targetDescription!: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10_080)
  rtoTargetMinutes?: number;
}

export class RejectRestoreDto {
  @IsString()
  @MinLength(3)
  reason!: string;
}

export class CompleteRestoreDto {
  @IsOptional()
  @IsString()
  note?: string;
}
