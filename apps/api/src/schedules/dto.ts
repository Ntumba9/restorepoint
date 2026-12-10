import {
  IsBoolean,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class CreateScheduleDto {
  /** Five-field cron: minute hour day-of-month month day-of-week. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  cronExpression!: string;

  /** IANA zone the expression is written in, e.g. Africa/Johannesburg. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  timezone!: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  /**
   * Optional. Without it the schedule attaches to the organisation's "default"
   * retention policy, created on first use.
   */
  @IsOptional()
  @IsUUID()
  retentionPolicyId?: string;
}

export class UpdateScheduleDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(120)
  cronExpression?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  timezone?: string;

  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsUUID()
  retentionPolicyId?: string;
}

export class CreateRetentionPolicyDto {
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(3650)
  keepDaily?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(520)
  keepWeekly?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(120)
  keepMonthly?: number;
}
