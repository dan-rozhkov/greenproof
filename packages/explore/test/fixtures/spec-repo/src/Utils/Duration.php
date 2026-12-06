<?php

class Duration
{
    public const FORMAT_DECIMAL = 'decimal';
    public const FORMAT_COLON = 'colon';

    public function parseDuration(string $duration): int
    {
        return (int) ((float) str_replace(',', '.', $duration) * 3600);
    }
}
